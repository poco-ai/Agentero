//! Check imports structurally, including aliases and grouped use trees.
use syn::{visit::Visit, UseTree};

struct Boundaries<'a> {
    file: &'a str,
    violations: &'a mut Vec<String>,
}

impl Boundaries<'_> {
    fn check(&mut self, root: &str, name: &str) {
        let forbidden = match root {
            "crate" if self.file.starts_with("core/") => {
                matches!(name, "app" | "features" | "integration")
            }
            "crate" if self.file.starts_with("features/") => matches!(name, "app" | "integration"),
            "tauri" => name == "Emitter" && self.file != "integration/bridge/client.rs",
            _ => false,
        };
        if forbidden {
            self.violations
                .push(format!("{}: {root}::{name}", self.file));
        }
    }

    fn import(&mut self, root: Option<&str>, tree: &UseTree) {
        let name = match tree {
            UseTree::Group(g) => {
                for item in &g.items {
                    self.import(root, item);
                }
                return;
            }
            UseTree::Path(p) if root.is_none() => {
                return self.import(Some(&p.ident.to_string()), &p.tree)
            }
            UseTree::Path(p) => &p.ident,
            UseTree::Name(n) => &n.ident,
            UseTree::Rename(r) => &r.ident,
            UseTree::Glob(_) => return,
        };
        if let Some(root) = root {
            self.check(root, &name.to_string());
        }
    }
}
impl<'ast> Visit<'ast> for Boundaries<'_> {
    fn visit_item_use(&mut self, item: &syn::ItemUse) {
        self.import(None, &item.tree);
    }
    fn visit_path(&mut self, path: &syn::Path) {
        if path.segments.len() >= 2 {
            self.check(
                &path.segments[0].ident.to_string(),
                &path.segments[1].ident.to_string(),
            );
        }
        syn::visit::visit_path(self, path);
    }
    fn visit_expr_method_call(&mut self, call: &syn::ExprMethodCall) {
        if !matches!(
            self.file,
            "core/events_contract.rs" | "integration/bridge/client.rs"
        ) {
            let method = call.method.to_string();
            if matches!(
                method.as_str(),
                "emit_to"
                    | "emit_all"
                    | "emit_filter"
                    | "emit_str"
                    | "emit_str_to"
                    | "emit_str_filter"
            ) || (method == "emit" && matches!(call.args.first(), Some(syn::Expr::Lit(_))))
            {
                self.violations.push(format!("{}: raw {method}", self.file));
            }
        }
        syn::visit::visit_expr_method_call(self, call);
    }
}

#[test]
fn rust_layering_and_event_delivery() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut violations = Vec::new();
    for entry in walkdir::WalkDir::new(&root) {
        let entry = entry.unwrap();
        let path = entry.path();
        if path.extension().is_none_or(|ext| ext != "rs") {
            continue;
        }
        let file = path
            .strip_prefix(&root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let source = std::fs::read_to_string(path).unwrap();
        let parsed = syn::parse_file(&source).unwrap_or_else(|err| panic!("{file}: {err}"));
        Boundaries {
            file: &file,
            violations: &mut violations,
        }
        .visit_file(&parsed);
    }
    assert!(violations.is_empty(), "{}", violations.join("\n"));
}
