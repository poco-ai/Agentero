//! Resolve literal write operands only. Neither commands nor scripts run here.
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tree_sitter::{Node, Parser};

fn children(node: Node<'_>) -> impl DoubleEndedIterator<Item = Node<'_>> {
    (0..node.named_child_count()).filter_map(move |i| node.named_child(i as u32))
}

fn text<'a>(node: Node<'_>, source: &'a str) -> &'a str {
    &source[node.byte_range()]
}

pub(super) fn targets(input: &Value, cwd: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let command = input
        .get("command")
        .or_else(|| input.get("cmd"))
        .unwrap_or(input);
    let argv = match command {
        Value::Array(parts) => parts.split_first(),
        Value::String(script) => match input["args"].as_array().filter(|a| !a.is_empty()) {
            Some(args) => Some((command, args.as_slice())),
            None => {
                shell(script, cwd, &mut out, 0);
                return out;
            }
        },
        _ => None,
    };
    if let Some((Value::String(name), args)) = argv {
        exec(
            name,
            args.iter().map(Value::as_str).collect(),
            None,
            cwd,
            &mut out,
            0,
        );
    }
    out
}

fn shell(source: &str, cwd: &Path, out: &mut Vec<PathBuf>, depth: usize) {
    let mut parser = Parser::new();
    if parser
        .set_language(&tree_sitter_bash::LANGUAGE.into())
        .is_err()
    {
        return;
    }
    let Some(tree) = parser.parse(source, None) else {
        return;
    };
    if tree.root_node().has_error() {
        return;
    }
    shell_scope(tree.root_node(), source, cwd, out, depth);
}

fn shell_scope(root: Node<'_>, source: &str, cwd: &Path, out: &mut Vec<PathBuf>, depth: usize) {
    if depth > 4 {
        return;
    }
    let mut cwd = cwd.to_owned();
    let mut stack: Vec<_> = children(root).rev().map(|cmd| (cmd, None)).collect();
    while let Some((node, redirects)) = stack.pop() {
        match node.kind() {
            "list" | "pipeline" => {
                // Bash may attach a redirect to the whole list. Resolve it
                // with the last command, after preceding directory changes.
                let mut commands = children(node).rev();
                if let Some(last) = commands.next() {
                    stack.push((last, redirects));
                }
                stack.extend(commands.map(|cmd| (cmd, None)));
            }
            "redirected_statement" | "command" | "subshell" => {
                if let Some(body) = node.child_by_field_name("body") {
                    stack.push((body, Some(node)));
                    continue;
                }
                let mut stdin = None;
                for redirect in std::iter::once(node).chain(redirects).flat_map(children) {
                    match redirect.kind() {
                        "file_redirect" => {
                            let Some(dest) = redirect.child_by_field_name("destination") else {
                                continue;
                            };
                            let op = source[redirect.start_byte()..dest.start_byte()]
                                .trim()
                                .trim_start_matches(|c: char| c.is_ascii_digit());
                            if matches!(op, ">" | ">>" | ">|" | "&>" | "&>>") {
                                if let Some(name) = literal(dest, source) {
                                    out.push(cwd.join(name));
                                }
                            }
                        }
                        "heredoc_redirect" => {
                            stdin = children(redirect)
                                .find(|n| n.kind() == "heredoc_body")
                                .map(|n| text(n, source));
                        }
                        _ => {}
                    }
                }
                if node.kind() == "subshell" {
                    // Group redirects use the outer cwd. A cd inside (...) stays local.
                    shell_scope(node, source, &cwd, out, depth + 1);
                    continue;
                }
                let Some(name) = node.child_by_field_name("name") else {
                    continue;
                };
                let mut cursor = node.walk();
                let args: Vec<_> = node
                    .children_by_field_name("argument", &mut cursor)
                    .map(|arg| literal(arg, source))
                    .collect();
                let name = text(name, source);
                if name == "cd" {
                    // An unresolved directory invalidates subsequent relative paths.
                    let [Some(dir)] = args.as_slice() else { return };
                    if dir.starts_with('-') {
                        return;
                    }
                    cwd.push(dir);
                    continue;
                }
                let args = args.iter().map(Option::as_deref).collect();
                exec(name, args, stdin, &cwd, out, depth);
            }
            _ => {}
        }
    }
}

fn literal(node: Node<'_>, source: &str) -> Option<String> {
    let raw = text(node, source);
    if !matches!(
        node.kind(),
        "word" | "string" | "raw_string" | "concatenation" | "number"
    ) || (node.kind() == "word" && (raw.contains(['*', '?', '[', '{']) || raw.starts_with('~')))
        || children(node).any(|part| {
            matches!(
                part.kind(),
                "simple_expansion" | "expansion" | "command_substitution" | "arithmetic_expansion"
            )
        })
    {
        return None;
    }
    let mut words = shell_words::split(raw).ok()?;
    (words.len() == 1).then(|| words.remove(0))
}

fn exec(
    name: &str,
    args: Vec<Option<&str>>,
    stdin: Option<&str>,
    cwd: &Path,
    out: &mut Vec<PathBuf>,
    depth: usize,
) {
    let Some(name) = Path::new(name).file_name().and_then(|s| s.to_str()) else {
        return;
    };
    match name {
        "sh" | "bash" | "zsh" | "dash" => {
            if let Some([Some(flag), Some(script)]) = args.get(..2) {
                if flag.starts_with('-') && flag.contains('c') {
                    shell(script, cwd, out, depth + 1);
                }
            }
        }
        "python" | "python3" | "python.exe" | "python3.exe" => {
            let script = match args.as_slice() {
                [Some("-c"), Some(code), ..] => Some(*code),
                [] | [Some("-"), ..] => stdin,
                _ => None,
            };
            if let Some(code) = script {
                python(code, cwd, out);
            }
        }
        "cp" | "mv" => {
            let Some((Some(dest), sources)) = args.split_last() else {
                return;
            };
            if dest.starts_with('-') {
                return;
            }
            let dest = cwd.join(dest);
            let folder = dest.is_dir();
            for src in sources.iter().flatten().filter(|s| !s.starts_with('-')) {
                if name == "mv" {
                    out.push(cwd.join(src));
                }
                if folder {
                    if let Some(file) = Path::new(src).file_name() {
                        out.push(dest.join(file));
                    }
                } else {
                    out.push(dest.clone());
                }
            }
        }
        "rm" | "tee" => out.extend(
            args.iter()
                .flatten()
                .filter(|a| !a.starts_with('-'))
                .map(|a| cwd.join(a)),
        ),
        "sed"
            if args
                .iter()
                .flatten()
                .any(|a| a.starts_with("-i") || a.starts_with("--in-place")) =>
        {
            let mut expression = false;
            let mut skip = false;
            for arg in args {
                if skip {
                    skip = false;
                    continue;
                }
                match arg {
                    Some("-e" | "-f") => {
                        expression = true;
                        skip = true;
                    }
                    Some(a) if a.starts_with('-') || a.is_empty() => {}
                    _ if !expression => expression = true,
                    Some(path) => out.push(cwd.join(path)),
                    None => {}
                }
            }
        }
        _ => {}
    }
}

type Bindings = HashMap<String, String>;

fn constant(node: Node<'_>, src: &str, vars: &Bindings, depth: usize) -> Option<String> {
    if depth > 24 {
        return None;
    }
    let resolve = |n| constant(n, src, vars, depth + 1);
    match node.kind() {
        "string" => {
            let raw = text(node, src);
            let quote = raw.chars().next()?;
            if !matches!(quote, '\'' | '"') || raw.contains('\\') {
                return None;
            }
            Some(raw.strip_prefix(quote)?.strip_suffix(quote)?.to_owned())
        }
        "identifier" => vars.get(text(node, src)).cloned(),
        "parenthesized_expression" => resolve(node.named_child(0)?),
        "call"
            if matches!(
                text(node.child_by_field_name("function")?, src),
                "Path" | "pathlib.Path"
            ) =>
        {
            let mut path = PathBuf::new();
            for arg in children(node.child_by_field_name("arguments")?) {
                path.push(resolve(arg)?);
            }
            path.to_str().map(str::to_owned)
        }
        "binary_operator" => {
            let left = resolve(node.child_by_field_name("left")?)?;
            let right = resolve(node.child_by_field_name("right")?)?;
            if left.len() + right.len() > 4096 {
                return None;
            }
            match text(node.child_by_field_name("operator")?, src) {
                "/" => Path::new(&left).join(right).to_str().map(str::to_owned),
                "+" => Some(left + &right),
                _ => None,
            }
        }
        _ => None,
    }
}

fn python_write(call: Node<'_>, src: &str, vars: &Bindings) -> Option<String> {
    let function = call.child_by_field_name("function")?;
    let args = call.child_by_field_name("arguments")?;
    let resolve = |n| constant(n, src, vars, 0);
    let (path, mode_index) = if text(function, src) == "open" {
        (resolve(args.named_child(0)?)?, 1)
    } else {
        let method = text(function.child_by_field_name("attribute")?, src);
        let path = resolve(function.child_by_field_name("object")?)?;
        match method {
            "write_text" | "write_bytes" | "unlink" | "touch" => return Some(path),
            "open" => (path, 0),
            _ => return None,
        }
    };
    let mode = args.named_child(mode_index)?;
    let mode = if mode.kind() == "keyword_argument"
        && text(mode.child_by_field_name("name")?, src) == "mode"
    {
        mode.child_by_field_name("value")?
    } else {
        mode
    };
    let mode = resolve(mode)?;
    mode.contains(['w', 'a', 'x', '+']).then_some(path)
}

fn python(src: &str, cwd: &Path, out: &mut Vec<PathBuf>) {
    let mut parser = Parser::new();
    if parser
        .set_language(&tree_sitter_python::LANGUAGE.into())
        .is_err()
    {
        return;
    }
    let Some(tree) = parser.parse(src, None) else {
        return;
    };
    if tree.root_node().has_error() {
        return;
    }
    let mut vars = Bindings::new();
    for statement in children(tree.root_node()) {
        let mut stack = vec![statement];
        while let Some(node) = stack.pop() {
            match node.kind() {
                "call" => {
                    if let Some(path) = python_write(node, src, &vars) {
                        out.push(cwd.join(path));
                    }
                }
                "assignment" => {
                    if let (Some(name), Some(expr)) = (
                        node.child_by_field_name("left"),
                        node.child_by_field_name("right"),
                    ) {
                        if name.kind() == "identifier" {
                            let key = text(name, src);
                            let value = constant(expr, src, &vars, 0);
                            vars.remove(key);
                            if let Some(value) = value {
                                vars.insert(key.to_owned(), value);
                            }
                        }
                    }
                }
                "expression_statement"
                | "attribute"
                | "with_statement"
                | "with_clause"
                | "with_item"
                | "as_pattern"
                | "block"
                | "parenthesized_expression" => {}
                _ => continue,
            }
            stack.extend(children(node).rev());
        }
    }
}
