use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Field {
    pub index: usize,
    pub code: String,
    pub text: String,
    pub start: i64,
    pub end: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Snapshot {
    pub name: String,
    pub path: String,
    pub content: String,
    pub fields: Vec<Field>,
    pub start: i64,
    pub end: i64,
    pub story: String,
}

#[cfg(any(target_os = "macos", windows))]
fn write_request_file(input: &serde_json::Value) -> Result<tempfile::TempPath, String> {
    use std::io::Write;
    let mut file = tempfile::NamedTempFile::new().map_err(|e| e.to_string())?;
    file.write_all(&serde_json::to_vec(input).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    file.flush().map_err(|e| e.to_string())?;
    // Close the file handle before spawning the child driver so Windows does
    // not reject child reads with a sharing violation while keeping cleanup on drop.
    Ok(file.into_temp_path())
}

#[cfg(target_os = "macos")]
pub async fn execute(input: serde_json::Value) -> Result<serde_json::Value, String> {
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;
    let json_path = write_request_file(&input)?;
    let mut child = tokio::process::Command::new("/usr/bin/osascript")
        .args([
            "-l",
            "JavaScript",
            "-",
            json_path.to_str().ok_or("word.invalidPath")?,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| e.to_string())?;
    child
        .stdin
        .take()
        .ok_or("word.driverFailed")?
        .write_all(include_bytes!("mac-word.js"))
        .await
        .map_err(|e| e.to_string())?;
    let output = tokio::time::timeout(std::time::Duration::from_secs(45), child.wait_with_output())
        .await
        .map_err(|_| "word.timeout".to_string())?
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())
}

#[cfg(windows)]
pub async fn execute(input: serde_json::Value) -> Result<serde_json::Value, String> {
    run_powershell_script(include_str!("win-word.ps1"), &input, &[]).await
}

#[cfg(windows)]
async fn run_powershell_script(
    script: &str,
    input: &serde_json::Value,
    extra_args: &[&std::ffi::OsStr],
) -> Result<serde_json::Value, String> {
    let json_path = write_request_file(input)?;
    let script_path = std::env::temp_dir().join(format!(
        "agentero-word-{}.ps1",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::write(&script_path, script).map_err(|e| e.to_string())?;
    let _script = ScriptFile(script_path.clone());
    let mut command = tokio::process::Command::new(powershell_exe());
    command.args([
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
    ]);
    command.arg(&script_path).arg(json_path.as_os_str());
    command.args(extra_args);
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(45),
        crate::core::process::command_output(&mut command),
    )
    .await
    .map_err(|_| "word.timeout".to_string())?
    .map_err(|e| e.to_string())?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if err.is_empty() {
            "word.driverFailed".into()
        } else {
            err
        });
    }
    let stdout = strip_bom(&output.stdout);
    serde_json::from_slice(stdout.trim_ascii()).map_err(|e| e.to_string())
}

#[cfg(windows)]
struct ScriptFile(std::path::PathBuf);

#[cfg(windows)]
impl Drop for ScriptFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[cfg(windows)]
fn powershell_exe() -> std::path::PathBuf {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let native =
        std::path::PathBuf::from(&root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    if cfg!(not(target_pointer_width = "64")) {
        return native;
    }
    let wow64 =
        std::path::PathBuf::from(&root).join(r"SysWOW64\WindowsPowerShell\v1.0\powershell.exe");
    if use_wow64_powershell(
        running_winword_is_32bit(),
        word_server_registered(false),
        word_server_registered(true),
    ) && wow64.is_file()
    {
        wow64
    } else {
        native
    }
}

/// `running_is_32bit` comes from the live WINWORD.EXE. Registry views are the
/// fallback when Word is not running or its process cannot be opened.
#[cfg(windows)]
fn use_wow64_powershell(running_is_32bit: Option<bool>, office64: bool, office32: bool) -> bool {
    match running_is_32bit {
        Some(value) => value,
        None => office32 && !office64,
    }
}

#[cfg(windows)]
fn word_server_registered(wow64_view: bool) -> bool {
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY};
    use winreg::RegKey;
    let flags = KEY_READ
        | if wow64_view {
            KEY_WOW64_32KEY
        } else {
            KEY_WOW64_64KEY
        };
    RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey_with_flags(
            r"Software\Classes\CLSID\{000209FF-0000-0000-C000-000000000046}\LocalServer32",
            flags,
        )
        .and_then(|key| key.get_value::<String, _>(""))
        .is_ok()
}

#[cfg(windows)]
fn running_winword_is_32bit() -> Option<bool> {
    use std::mem::size_of;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap.is_null() || snap == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: u32::try_from(size_of::<PROCESSENTRY32W>()).unwrap_or(0),
            ..PROCESSENTRY32W::default()
        };
        let mut saw_32 = false;
        let mut saw_64 = false;
        let mut more = Process32FirstW(snap, &mut entry);
        while more != 0 {
            let end = entry
                .szExeFile
                .iter()
                .position(|unit| *unit == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
            if name.eq_ignore_ascii_case("WINWORD.EXE") {
                match process_is_wow64(entry.th32ProcessID) {
                    Some(true) => saw_32 = true,
                    Some(false) => saw_64 = true,
                    None => {}
                }
            }
            more = Process32NextW(snap, &mut entry);
        }
        CloseHandle(snap);
        if saw_32 && !saw_64 {
            Some(true)
        } else if saw_64 {
            Some(false)
        } else {
            None
        }
    }
}

#[cfg(windows)]
fn process_is_wow64(pid: u32) -> Option<bool> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        IsWow64Process, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut wow64 = 0;
        let ok = IsWow64Process(handle, &mut wow64);
        CloseHandle(handle);
        if ok == 0 {
            None
        } else {
            Some(wow64 != 0)
        }
    }
}

#[cfg(windows)]
fn strip_bom(bytes: &[u8]) -> &[u8] {
    bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub async fn execute(_: serde_json::Value) -> Result<serde_json::Value, String> {
    Err("word.platformUnsupported".into())
}

pub async fn read() -> Result<Snapshot, String> {
    serde_json::from_value(execute(serde_json::json!({"action":"read"})).await?)
        .map_err(|e| e.to_string())
}

#[cfg(all(windows, test))]
mod windows_tests {
    use super::{
        execute, run_powershell_script, use_wow64_powershell, write_request_file, ScriptFile,
        Snapshot,
    };

    #[test]
    fn powershell_follows_the_running_word_process() {
        assert!(use_wow64_powershell(Some(true), true, true));
        assert!(!use_wow64_powershell(Some(false), false, true));
        assert!(use_wow64_powershell(None, false, true));
        assert!(!use_wow64_powershell(None, true, true));
        assert!(!use_wow64_powershell(None, false, false));
    }

    #[tokio::test]
    async fn windows_powershell_reads_closed_request_temp_file_without_sharing_violation() {
        // Exercises the real production win-word.ps1 path cross-process:
        // Windows PowerShell 5.1 must successfully read and deserialize the
        // request JSON (no file-sharing lock error) before reaching Word COM.
        let err = execute(serde_json::json!({ "action": "read" }))
            .await
            .expect_err("CI runner has no active Word document");
        assert!(
            !err.contains("ReadAllText"),
            "request JSON handle leaked across process boundary: {err}"
        );
        assert_eq!(
            err, "word.noDocument",
            "expected locale-independent word.noDocument after reading request JSON, got: {err}"
        );
    }

    const MOCK_HARNESS: &str = r#"
$ErrorActionPreference = "Stop"
. $args[1]
$utf8 = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Web.Extensions
$fixtureSer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$fixture = $fixtureSer.DeserializeObject([System.IO.File]::ReadAllText($args[2], $utf8))

$fieldsObj = [PSCustomObject]@{ _items = (New-Object System.Collections.ArrayList) }
foreach ($f in @($fixture["fields"])) {
    if ($null -eq $f) { continue }
    [void]$fieldsObj._items.Add([PSCustomObject]@{
        Code = [PSCustomObject]@{ Text = [string]$f["code"]; Start = [int64]$f["start"]; End = [int64]$f["end"] }
        Result = [PSCustomObject]@{ Text = [string]$f["text"]; End = [int64]$f["end"] }
        ShowCodes = $true
    })
}
$fieldsObj | Add-Member -MemberType ScriptProperty -Name Count -Value { return $this._items.Count }
$fieldsObj | Add-Member -MemberType ScriptMethod -Name Item -Value {
    param([int]$idx)
    return $this._items[$idx - 1]
}
$fieldsObj | Add-Member -MemberType ScriptMethod -Name Add -Value {
    param($range, $fieldType, $text, $preserve)
    $start = [int64]$range.Start
    $f = [PSCustomObject]@{
        Code = [PSCustomObject]@{ Text = " PRINTDATE "; Start = $start + 1; End = $start + 11 }
        Result = [PSCustomObject]@{ Text = "0000/0/0"; End = $start + 10 }
        ShowCodes = $true
    }
    [void]$this._items.Add($f)
    return $f
}

$contentText = [string]$fixture["content"]
$doc = [PSCustomObject]@{
    ReadOnly = $false
    TrackRevisions = $false
    Footnotes = [PSCustomObject]@{ Count = 0 }
    Endnotes = [PSCustomObject]@{ Count = 0 }
    Name = [string]$fixture["name"]
    FullName = [string]$fixture["path"]
    Content = [PSCustomObject]@{ Text = $contentText; End = [int64]($contentText.Length + 64) }
    Fields = $fieldsObj
}
$doc | Add-Member -MemberType ScriptMethod -Name Range -Value {
    param([int]$start, [int]$end)
    return [PSCustomObject]@{ Start = [int64]$start; End = [int64]$end }
}

$word = [PSCustomObject]@{
    Documents = [PSCustomObject]@{ Count = 1 }
    ActiveDocument = $doc
    Selection = [PSCustomObject]@{
        StoryType = 1
        Start = [int64]$fixture["start"]
        End = [int64]$fixture["end"]
    }
}
$word | Add-Member -MemberType ScriptMethod -Name Activate -Value { return $true }

Invoke-WordDriver -InputPath $args[0] -Word $word
"#;

    async fn run_mock_driver(
        request: serde_json::Value,
        fixture: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let driver_path = std::env::temp_dir().join(format!(
            "agentero-word-driver-test-{}.ps1",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::write(&driver_path, include_str!("win-word.ps1")).map_err(|e| e.to_string())?;
        let _driver = ScriptFile(driver_path.clone());
        let fixture_path = write_request_file(&fixture)?;
        run_powershell_script(
            MOCK_HARNESS,
            &request,
            &[driver_path.as_os_str(), fixture_path.as_os_str()],
        )
        .await
    }

    #[tokio::test]
    async fn windows_powershell_serializes_snapshots_with_zero_one_and_multiple_fields() {
        for field_count in [0usize, 1, 2] {
            let fields: Vec<serde_json::Value> = (0..field_count)
                .map(|i| {
                    serde_json::json!({
                        "code": format!(" ADDIN ZOTERO_ITEM CSL_CITATION {{\"id\":\"p{i}\"}} "),
                        "text": format!("[{}]", i + 1),
                        "start": (i as i64) * 20 + 2,
                        "end": (i as i64) * 20 + 15,
                    })
                })
                .collect();
            let fixture = serde_json::json!({
                "name": "论文草稿.docx",
                "path": "C:\\Users\\test\\论文草稿.docx",
                "content": "正文第一段。\r",
                "fields": fields,
                "start": 4,
                "end": 4,
            });
            let value = run_mock_driver(serde_json::json!({ "action": "read" }), fixture)
                .await
                .unwrap_or_else(|e| panic!("read failed for {field_count} fields: {e}"));
            let snapshot: Snapshot = serde_json::from_value(value).unwrap();
            assert_eq!(snapshot.name, "论文草稿.docx");
            assert_eq!(snapshot.path, "C:\\Users\\test\\论文草稿.docx");
            assert_eq!(snapshot.content, "正文第一段。\r");
            assert_eq!(snapshot.fields.len(), field_count);
            assert_eq!(snapshot.start, 4);
            assert_eq!(snapshot.end, 4);
            assert_eq!(snapshot.story, "wdMainTextStory");
        }
    }

    #[tokio::test]
    async fn windows_powershell_apply_inserts_updates_and_rejects_stale_snapshots() {
        // 1. Insert first citation into a blank document (empty `changes`).
        let blank_fixture = serde_json::json!({
            "name": "Document1.docx",
            "path": "C:\\Document1.docx",
            "content": "\r",
            "fields": [],
            "start": 0,
            "end": 0,
        });
        let blank_snapshot = run_mock_driver(
            serde_json::json!({ "action": "read" }),
            blank_fixture.clone(),
        )
        .await
        .unwrap();
        let inserted = run_mock_driver(
            serde_json::json!({
                "action": "apply",
                "snapshot": blank_snapshot,
                "changes": [],
                "insert": {
                    "code": " ADDIN ZOTERO_ITEM CSL_CITATION {\"v\":1} ",
                    "text": "(Smith, 2024)",
                },
            }),
            blank_fixture,
        )
        .await
        .unwrap();
        assert_eq!(inserted, serde_json::json!({ "ok": true }));

        // 2. Update existing citation + insert bibliography on a populated document.
        let existing_fixture = serde_json::json!({
            "name": "Paper.docx",
            "path": "C:\\Paper.docx",
            "content": "Intro [1].\r",
            "fields": [{
                "code": " ADDIN ZOTERO_ITEM CSL_CITATION {\"v\":1} ",
                "text": "[1]",
                "start": 7,
                "end": 10,
            }],
            "start": 11,
            "end": 11,
        });
        let existing_snapshot = run_mock_driver(
            serde_json::json!({ "action": "read" }),
            existing_fixture.clone(),
        )
        .await
        .unwrap();
        let updated = run_mock_driver(
            serde_json::json!({
                "action": "apply",
                "snapshot": existing_snapshot,
                "changes": [{
                    "index": 0,
                    "code": " ADDIN ZOTERO_ITEM CSL_CITATION {\"v\":1,\"n\":2} ",
                    "text": "[2]",
                }],
                "insert": {
                    "code": " ADDIN ZOTERO_BIBL {\"agentero\":{\"version\":1,\"style\":\"ieee\"}} ",
                    "text": "[1] A.\r[2] B.",
                },
            }),
            existing_fixture.clone(),
        )
        .await
        .unwrap();
        assert_eq!(updated, serde_json::json!({ "ok": true }));

        // 3. Stale selection must be rejected before writing.
        let mut stale_snapshot = existing_snapshot;
        stale_snapshot["start"] = serde_json::json!(0);
        let err = run_mock_driver(
            serde_json::json!({
                "action": "apply",
                "snapshot": stale_snapshot,
                "changes": [],
                "insert": null,
            }),
            existing_fixture,
        )
        .await
        .expect_err("stale selection must be rejected");
        assert_eq!(err, "word.selectionChanged");
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn win_word_script_is_ascii_and_avoids_js_serializer_serialize() {
        let script = include_str!("win-word.ps1");
        assert!(
            script.is_ascii(),
            "win-word.ps1 must stay pure ASCII so Windows PowerShell 5.1 never mis-decodes it under ANSI codepages"
        );
        assert!(
            !script.contains(".Serialize("),
            "win-word.ps1 must not call JavaScriptSerializer.Serialize on PowerShell objects"
        );
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn write_request_file_flushes_closes_handle_and_cleans_up_on_drop() {
        let payload = serde_json::json!({ "action": "read", "title": "论文测试" });
        let temp_path = super::write_request_file(&payload).unwrap();
        let disk_path = temp_path.to_path_buf();
        let raw = std::fs::read(&disk_path).unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&raw).unwrap();
        assert_eq!(parsed, payload);
        drop(temp_path);
        assert!(
            !disk_path.exists(),
            "TempPath must delete the temporary request file on drop"
        );
    }
}
