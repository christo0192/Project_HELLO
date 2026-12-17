# Lexy lab: the Windows speech helper (System.Speech), one persistent process driven over stdin/stdout.
# Nothing leaves the laptop: the recogniser and the synthesiser are the ones built into Windows.
#
# One request per line on stdin, one answer per line on stdout. Text and audio travel as base64 so
# nothing needs JSON escaping in Windows PowerShell 5.1:
#   PING <id>                         -> R <id> ok <ms> <0> <base64 of "voices|recognizers">
#   SAY <id> <voice> <base64 utf8>    -> R <id> ok <ms> <sample rate> <base64 PCM s16le mono>
#   HEAR <id> <base64 wav>            -> R <id> ok <ms> <confidence> <base64 utf8 text>
#   QUIT
# A failure answers  R <id> err <ms> <closed word> -
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
[Console]::InputEncoding = [Text.Encoding]::ASCII
[Console]::OutputEncoding = [Text.Encoding]::ASCII

$rate = 16000
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo($rate, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$recognizer = $null

function Get-Recognizer {
    if ($null -ne $script:recognizer) { return $script:recognizer }
    $infos = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
    $pick = $infos | Where-Object { $_.Culture.Name -eq 'en-IN' } | Select-Object -First 1
    if (-not $pick) { $pick = $infos | Where-Object { $_.Culture.Name -like 'en-*' } | Select-Object -First 1 }
    if (-not $pick) { throw 'no_recognizer' }
    $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($pick)
    $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
    $engine.BabbleTimeout = [TimeSpan]::FromSeconds(0)
    $engine.InitialSilenceTimeout = [TimeSpan]::FromSeconds(0)
    $engine.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(300)
    $script:recognizer = $engine
    return $engine
}

function Send-Answer([string]$id, [string]$status, [long]$ms, [string]$extra, [string]$payload) {
    [Console]::Out.WriteLine("R $id $status $ms $extra $payload")
    [Console]::Out.Flush()
}

function B64([string]$text) { return [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text)) }

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $parts = $line.Split(' ')
    $op = $parts[0]
    if ($op -eq 'QUIT') { break }
    $id = if ($parts.Length -gt 1) { $parts[1] } else { '0' }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    try {
        if ($op -eq 'PING') {
            $voices = ($synth.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo.Name }) -join ','
            $recs = ([System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers() | ForEach-Object { $_.Culture.Name }) -join ','
            Send-Answer $id 'ok' $watch.ElapsedMilliseconds '0' (B64 "$voices|$recs")
        }
        elseif ($op -eq 'SAY') {
            $voice = $parts[2]
            $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[3]))
            if ($voice -and $voice -ne '-') {
                $match = $synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Name -like "*$voice*" } | Select-Object -First 1
                if ($match) { $synth.SelectVoice($match.VoiceInfo.Name) }
            }
            $ms = New-Object IO.MemoryStream
            $synth.SetOutputToAudioStream($ms, $format)
            $synth.Speak($text)
            $synth.SetOutputToNull()
            Send-Answer $id 'ok' $watch.ElapsedMilliseconds "$rate" ([Convert]::ToBase64String($ms.ToArray()))
            $ms.Dispose()
        }
        elseif ($op -eq 'HEAR') {
            $engine = Get-Recognizer
            $bytes = [Convert]::FromBase64String($parts[2])
            $ms = New-Object IO.MemoryStream(, $bytes)
            $engine.SetInputToWaveStream($ms)
            $words = New-Object System.Collections.Generic.List[string]
            $conf = New-Object System.Collections.Generic.List[double]
            for ($i = 0; $i -lt 20; $i++) {
                # once the stream is used up, Recognize says "no audio input" instead of returning null
                try { $result = $engine.Recognize() } catch { if ($i -gt 0) { break } else { throw } }
                if ($null -eq $result) { break }
                if ($result.Text) { $words.Add($result.Text); $conf.Add($result.Confidence) }
            }
            $engine.SetInputToNull()
            $ms.Dispose()
            $avg = if ($conf.Count) { ($conf | Measure-Object -Average).Average } else { 0 }
            Send-Answer $id 'ok' $watch.ElapsedMilliseconds ([string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.00}', $avg)) (B64 ($words -join ' '))
        }
        else {
            Send-Answer $id 'err' $watch.ElapsedMilliseconds 'unknown_op' '-'
        }
    }
    catch {
        $word = if ($_.Exception.Message -eq 'no_recognizer') { 'no_recognizer' } else { 'helper_error' }
        $detail = $_.Exception.GetType().Name + ': ' + $_.Exception.Message
        if ($detail.Length -gt 300) { $detail = $detail.Substring(0, 300) }
        Send-Answer $id 'err' $watch.ElapsedMilliseconds $word (B64 $detail)
    }
}
$synth.Dispose()
if ($null -ne $recognizer) { $recognizer.Dispose() }
