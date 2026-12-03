use serde::Serialize;
use serde_json::{Map, Value};
use wry::cookie::SameSite;

pub(super) const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;
pub(super) const MAX_COOKIE_ROWS: usize = 20000;
const INVALID_FILE: &str = "Invalid cookie file";
const FILE_TOO_LARGE: &str = "Cookie file exceeds 16 MiB";
const TOO_MANY_COOKIES: &str = "Cookie file exceeds 20000 entries";

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum CookieFileFormat {
    Json,
    Netscape,
}

// Credentials must not become serializable IPC data or diagnostic output.
pub struct ImportedCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub host_only: bool,
    pub secure: bool,
    pub http_only: bool,
    pub expires: Option<i64>,
    pub same_site: Option<wry::cookie::SameSite>,
}

#[derive(Serialize, specta::Type)]
pub struct CookieIssue {
    pub row: usize,
    pub reason: String,
}

pub struct ParsedCookieFile {
    pub format: CookieFileFormat,
    pub cookies: Vec<ImportedCookie>,
    pub issues: Vec<CookieIssue>,
}

pub fn parse(input: &str, now: i64) -> Result<ParsedCookieFile, String> {
    if input.len() > MAX_FILE_BYTES {
        return Err(FILE_TOO_LARGE.into());
    }
    let input = input.strip_prefix('\u{feff}').unwrap_or(input);
    if matches!(input.trim_start().chars().next(), Some('[' | '{')) {
        parse_json(input, now)
    } else {
        parse_netscape(input, now)
    }
}

fn parse_json(input: &str, now: i64) -> Result<ParsedCookieFile, String> {
    let rows: Vec<Map<String, Value>> =
        serde_json::from_str(input).map_err(|_| INVALID_FILE.to_owned())?;
    if rows.len() > MAX_COOKIE_ROWS {
        return Err(TOO_MANY_COOKIES.into());
    }
    let mut parsed = ParsedCookieFile {
        format: CookieFileFormat::Json,
        cookies: Vec::new(),
        issues: Vec::new(),
    };
    for (index, fields) in rows.iter().enumerate() {
        match json_cookie(fields).and_then(|cookie| validate_cookie(cookie, now)) {
            Ok(cookie) => parsed.cookies.push(cookie),
            Err(reason) => parsed.issues.push(CookieIssue {
                row: index + 1,
                reason: reason.into(),
            }),
        }
    }
    Ok(parsed)
}

fn json_cookie(fields: &Map<String, Value>) -> Result<ImportedCookie, &'static str> {
    match fields.get("partitioned") {
        None | Some(Value::Bool(false)) => {}
        Some(Value::Bool(true)) => return Err("partitioned"),
        Some(_) => return Err("invalid"),
    }
    match fields.get("partitionKey") {
        None | Some(Value::Null) => {}
        Some(Value::String(key)) if key.is_empty() => {}
        Some(Value::Object(key)) if key.is_empty() => {}
        Some(Value::String(_) | Value::Object(_)) => return Err("partitioned"),
        Some(_) => return Err("invalid"),
    }
    for field in ["priority", "sourceScheme"] {
        match fields.get(field) {
            None | Some(Value::Null) => {}
            Some(Value::String(value)) if value.is_empty() => {}
            Some(Value::String(_)) => return Err("unsupported"),
            Some(_) => return Err("invalid"),
        }
    }

    let raw_domain = string_field(fields, "domain")?;
    let host_only = match fields.get("hostOnly") {
        None => !raw_domain.starts_with('.'),
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err("invalid"),
    };
    let expires = match fields.get("expirationDate") {
        None | Some(Value::Null) => None,
        Some(value) => Some(unix_seconds(value)?),
    };
    let session = bool_field(fields, "session")?;
    let same_site = match fields.get("sameSite") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) if value.eq_ignore_ascii_case("unspecified") => None,
        Some(Value::String(value)) if value.eq_ignore_ascii_case("strict") => {
            Some(SameSite::Strict)
        }
        Some(Value::String(value)) if value.eq_ignore_ascii_case("lax") => Some(SameSite::Lax),
        Some(Value::String(value))
            if value.eq_ignore_ascii_case("none")
                || value.eq_ignore_ascii_case("no_restriction") =>
        {
            Some(SameSite::None)
        }
        Some(_) => return Err("invalid"),
    };

    Ok(ImportedCookie {
        name: string_field(fields, "name")?.to_owned(),
        value: string_field(fields, "value")?.to_owned(),
        domain: normalize_domain(raw_domain)?,
        path: string_field(fields, "path")?.to_owned(),
        host_only,
        secure: bool_field(fields, "secure")?,
        http_only: bool_field(fields, "httpOnly")?,
        expires: if session { None } else { expires },
        same_site,
    })
}

fn string_field<'a>(fields: &'a Map<String, Value>, field: &str) -> Result<&'a str, &'static str> {
    fields.get(field).and_then(Value::as_str).ok_or("invalid")
}

fn bool_field(fields: &Map<String, Value>, field: &str) -> Result<bool, &'static str> {
    match fields.get(field) {
        None => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err("invalid"),
    }
}

fn unix_seconds(value: &Value) -> Result<i64, &'static str> {
    let Value::Number(number) = value else {
        return Err("invalid");
    };
    if let Some(seconds) = number.as_i64() {
        return Ok(seconds);
    }
    if let Some(seconds) = number.as_u64() {
        return i64::try_from(seconds).map_err(|_| "invalid");
    }
    let seconds = number.as_f64().ok_or("invalid")?.trunc();
    // i64::MAX rounds up to 2^63 as f64; that upper bound must be exclusive.
    if !seconds.is_finite() || seconds < i64::MIN as f64 || seconds >= -(i64::MIN as f64) {
        return Err("invalid");
    }
    Ok(seconds as i64)
}

fn parse_netscape(input: &str, now: i64) -> Result<ParsedCookieFile, String> {
    let mut parsed = ParsedCookieFile {
        format: CookieFileFormat::Netscape,
        cookies: Vec::new(),
        issues: Vec::new(),
    };
    let mut recognized = false;
    let mut rows = 0;
    for (index, line) in input.lines().enumerate() {
        if line.trim().is_empty() && !line.contains('\t') {
            continue;
        }
        // This prefix is a cookie attribute, not a comment. Inspect it first.
        let (line, http_only) = match line.strip_prefix("#HttpOnly_") {
            Some(line) => (line, true),
            None if line.trim_start().starts_with('#') => {
                if line.trim_start().trim_end() == "# Netscape HTTP Cookie File" {
                    recognized = true;
                }
                continue;
            }
            None => (line, false),
        };
        rows += 1;
        if rows > MAX_COOKIE_ROWS {
            return Err(TOO_MANY_COOKIES.into());
        }
        // str::split retains the final empty column, unlike whitespace splits.
        let columns: Vec<&str> = line.splitn(8, '\t').collect();
        if columns.len() == 7 {
            recognized = true;
        }
        match netscape_cookie(&columns, http_only).and_then(|cookie| validate_cookie(cookie, now)) {
            Ok(cookie) => parsed.cookies.push(cookie),
            Err(reason) => parsed.issues.push(CookieIssue {
                row: index + 1,
                reason: reason.into(),
            }),
        }
    }
    if !recognized {
        return Err(INVALID_FILE.into());
    }
    Ok(parsed)
}

fn netscape_cookie(columns: &[&str], http_only: bool) -> Result<ImportedCookie, &'static str> {
    let [domain, subdomains, path, secure, expires, name, value] = columns else {
        return Err("invalid");
    };
    let expires = expires.parse::<i64>().map_err(|_| "invalid")?;
    Ok(ImportedCookie {
        name: (*name).to_owned(),
        value: (*value).to_owned(),
        domain: normalize_domain(domain)?,
        path: (*path).to_owned(),
        host_only: !netscape_bool(subdomains)?,
        secure: netscape_bool(secure)?,
        http_only,
        expires: (expires != 0).then_some(expires),
        same_site: None,
    })
}

fn netscape_bool(value: &str) -> Result<bool, &'static str> {
    match value {
        "TRUE" => Ok(true),
        "FALSE" => Ok(false),
        _ => Err("invalid"),
    }
}

pub(super) fn normalize_domain(raw: &str) -> Result<String, &'static str> {
    let host = raw.strip_prefix('.').unwrap_or(raw);
    if host.is_empty()
        || host.starts_with('.')
        || host.chars().any(|character| {
            character.is_control()
                || character.is_whitespace()
                || matches!(character, '*' | '%' | '/' | '\\' | '@' | '?' | '#')
        })
    {
        return Err("invalid");
    }
    let domain = url::Host::parse(host)
        .map_err(|_| "invalid")?
        .to_string()
        .to_ascii_lowercase();
    // IDNA can normalize non-ASCII punctuation into an ASCII leading dot.
    if domain.starts_with('.') || domain.contains('*') {
        return Err("invalid");
    }
    Ok(domain)
}

fn validate_cookie(cookie: ImportedCookie, now: i64) -> Result<ImportedCookie, &'static str> {
    if cookie.name.is_empty()
        || !cookie.name.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(
                    byte,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
        || cookie.value.chars().any(char::is_control)
        || !cookie.path.starts_with('/')
        || cookie.path.chars().any(char::is_control)
        || (cookie.same_site == Some(SameSite::None) && !cookie.secure)
        || (cookie.name.starts_with("__Secure-") && !cookie.secure)
        || (cookie.name.starts_with("__Host-")
            && (!cookie.secure || !cookie.host_only || cookie.path != "/"))
    {
        return Err("invalid");
    }
    if cookie.expires.is_some_and(|expires| expires <= now) {
        return Err("expired");
    }
    Ok(cookie)
}
