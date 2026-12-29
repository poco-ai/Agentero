# Agentero Word driver. Talks to the running Word.Application over COM.
# The JSON path is data, never code. Requires Windows PowerShell 5.1 -STA.
$ErrorActionPreference = "Stop"

function Write-Json($Value) {
    # ConvertTo-Json natively unwraps PowerShell ETS/PSObject wrappers on
    # function-returned Hashtables, whereas JavaScriptSerializer.Serialize
    # throws circular-reference errors on PSParameterizedProperty in PS 5.1.
    [Console]::Out.Write((ConvertTo-Json -InputObject $Value -Compress -Depth 10))
}

function Same-Text([string]$Actual, [string]$Expected) {
    # COM Result.Text keeps a trailing CR that AppleScript content() omits.
    return $Actual.TrimEnd("`r", "`n") -ceq $Expected.TrimEnd("`r", "`n")
}

function Find-FieldAt($Doc, [int64]$Start) {
    for ($i = 1; $i -le $Doc.Fields.Count; $i++) {
        $candidate = $Doc.Fields.Item($i)
        if ([int64]$candidate.Code.Start -eq $Start) { return $candidate }
    }
    return $null
}

function Read-Snapshot($Word, $Doc) {
    if ($Doc.ReadOnly) { throw "word.readOnly" }
    if ($Doc.TrackRevisions) { throw "word.trackChanges" }
    if ($Doc.Footnotes.Count -gt 0 -or $Doc.Endnotes.Count -gt 0) { throw "word.notesUnsupported" }
    $fields = New-Object System.Collections.ArrayList
    for ($i = 1; $i -le $Doc.Fields.Count; $i++) {
        $field = $Doc.Fields.Item($i)
        $resultText = ""
        $resultEnd = [int64]$field.Code.End
        if ($null -ne $field.Result) {
            $resultText = [string]$field.Result.Text
            $resultEnd = [int64]$field.Result.End
        }
        [void]$fields.Add(@{
            index = $i - 1
            code = [string]$field.Code.Text
            text = $resultText
            start = [int64]$field.Code.Start
            end = $resultEnd
        })
    }
    $selection = $Word.Selection
    $story = if ([int]$selection.StoryType -eq 1) { "wdMainTextStory" } else { "wdOtherStory" }
    return @{
        name = [string]$Doc.Name
        path = [string]$Doc.FullName
        content = [string]$Doc.Content.Text
        fields = $fields
        start = [int64]$selection.Start
        end = [int64]$selection.End
        story = $story
    }
}

function Test-ComUnavailable($Exception) {
    $cur = $Exception
    while ($null -ne $cur) {
        # MK_E_UNAVAILABLE (0x800401E3) = -2147221021 (Word not running)
        # CO_E_CLASSSTRING (0x800401F3) = -2147221005 (Word not installed)
        if ($cur.HResult -eq -2147221021 -or $cur.HResult -eq -2147221005) { return $true }
        $cur = $cur.InnerException
    }
    return $false
}

function Invoke-WordDriver {
    param(
        [string]$InputPath,
        $Word = $null
    )
    try {
        $utf8 = New-Object System.Text.UTF8Encoding $false
        [Console]::OutputEncoding = $utf8
        try { [Console]::InputEncoding = $utf8 } catch {}
        $OutputEncoding = $utf8
        Add-Type -AssemblyName System.Web.Extensions
        $serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
        $serializer.MaxJsonLength = 67108864
        if (-not $InputPath) { throw "word.invalidPath" }
        $raw = [System.IO.File]::ReadAllText($InputPath, $utf8)
        $request = $serializer.DeserializeObject($raw)
        if ($null -eq $Word) {
            $Word = [Runtime.InteropServices.Marshal]::GetActiveObject("Word.Application")
        }
        if ($Word.Documents.Count -lt 1) { throw "word.noDocument" }
        $doc = $Word.ActiveDocument

        $current = Read-Snapshot -Word $Word -Doc $doc
        if ($request["action"] -eq "read") {
            Write-Json $current
            exit 0
        }
        $expected = $request["snapshot"]
        if ($current.name -cne [string]$expected["name"] -or $current.path -cne [string]$expected["path"] -or $current.content -cne [string]$expected["content"]) {
            throw "word.documentChanged"
        }
        $expectedFields = @()
        if ($null -ne $expected["fields"]) { $expectedFields = @($expected["fields"]) }
        if ($current.fields.Count -ne $expectedFields.Count) { throw "word.documentChanged" }
        for ($i = 0; $i -lt $current.fields.Count; $i++) {
            $actual = $current.fields[$i]
            $prior = $expectedFields[$i]
            if ($actual.code -cne [string]$prior["code"] -or $actual.text -cne [string]$prior["text"] -or [int64]$actual.start -ne [int64]$prior["start"] -or [int64]$actual.end -ne [int64]$prior["end"]) {
                throw "word.documentChanged"
            }
        }
        if ($current.start -ne [int64]$expected["start"] -or $current.end -ne [int64]$expected["end"]) {
            throw "word.selectionChanged"
        }

        $changes = @()
        if ($null -ne $request["changes"]) { $changes = @($request["changes"]) }
        foreach ($change in $changes) {
            $index = [int]$change["index"]
            if ($index -lt 0 -or $index -ge $doc.Fields.Count) { throw "word.documentChanged" }
        }
        if ($changes.Count -gt 0) {
            $ordered = @($changes | Sort-Object { [int]$_["index"] } -Descending)
            foreach ($change in $ordered) {
                $field = $doc.Fields.Item([int]$change["index"] + 1)
                $field.Code.Text = [string]$change["code"]
                $field.Result.Text = [string]$change["text"]
                $field.ShowCodes = $false
                if (-not (Same-Text ([string]$field.Result.Text) ([string]$change["text"]))) { throw "word.insertFailed" }
            }
        }

        $insert = $request["insert"]
        if ($null -ne $insert) {
            $position = [int64]$expected["start"]
            foreach ($change in $changes) {
                $prior = $expectedFields[[int]$change["index"]]
                if ([int64]$prior["end"] -lt [int64]$expected["start"]) {
                    $position += ([string]$change["code"]).Length - ([string]$prior["code"]).Length
                    $position += ([string]$change["text"]).Length - ([string]$prior["text"]).Length
                }
            }
            $docEnd = [int64]$doc.Content.End
            if ($position -lt 0) { $position = 0 }
            if ($docEnd -gt 0 -and $position -gt ($docEnd - 1)) {
                $position = $docEnd - 1
            }
            $range = $doc.Range([int]$position, [int]$position)
            # An ADDIN field has no result separator, so the citation text would land
            # outside it. Start from a print-date field, which already has a result,
            # then replace its instruction. Same sequence as the macOS driver.
            $field = $doc.Fields.Add($range, 23, [Type]::Missing, $false)
            if ($null -eq $field) {
                $field = Find-FieldAt -Doc $doc -Start ($position + 1)
            }
            if ($null -eq $field) { throw "word.insertFailed" }
            $field.Code.Text = [string]$insert["code"]
            $field.Result.Text = [string]$insert["text"]
            if (-not (Same-Text ([string]$field.Result.Text) ([string]$insert["text"]))) { throw "word.insertFailed" }
            $field.ShowCodes = $false
            $end = [int64]$field.Result.End + 1
            $docEnd = [int64]$doc.Content.End
            if ($docEnd -gt 0 -and $end -gt ($docEnd - 1)) {
                $end = $docEnd - 1
            }
            $Word.Selection.Start = $end
            $Word.Selection.End = $end
        }
        try { $Word.Activate() | Out-Null } catch {}
        Write-Json @{ ok = $true }
        exit 0
    } catch {
        $message = "$_"
        if ($message -match "word\.[A-Za-z]+") {
            [Console]::Error.WriteLine($Matches[0])
        } elseif ((Test-ComUnavailable $_.Exception) -or ($message -match "0x800401E3|0x800401F3|Operation unavailable|Invalid class string")) {
            [Console]::Error.WriteLine("word.noDocument")
        } else {
            [Console]::Error.WriteLine($message)
        }
        exit 1
    }
}

if ($MyInvocation.InvocationName -ne ".") {
    Invoke-WordDriver -InputPath $args[0]
}
