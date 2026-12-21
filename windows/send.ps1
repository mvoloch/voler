# Sends files, or whatever is on the clipboard, to your Voler.
#   send.ps1 <file> [<file> ...]   used by File Explorer: right-click > Send to > Voler
#   send.ps1 -Clipboard            used by the keyboard shortcut (Ctrl+Alt+V by default)
# Clipboard: copied files are uploaded; an image (a screenshot) is uploaded; text with links saves
# the links; other text is saved as a note file. Uses only what ships with Windows (PowerShell 5.1, .NET).
param(
  [switch]$Clipboard,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Paths
)

$ErrorActionPreference = 'Stop'
$PT = (Get-UICulture).Name -like 'pt*'
function T([string]$en, [string]$pt) { if ($PT) { $pt } else { $en } }
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, System.Net.Http
$Dir = Join-Path $env:APPDATA 'Voler'
$ConfigFile = Join-Path $Dir 'config.json'

function Notify([string]$Title, [string]$Text, [bool]$IsError = $false) {
  $icon = New-Object System.Windows.Forms.NotifyIcon
  $icon.Icon = [System.Drawing.SystemIcons]::Information
  $icon.Visible = $true
  $kind = if ($IsError) { 'Error' } else { 'Info' }
  if ($Text.Length -gt 200) { $Text = $Text.Substring(0, 197) + '...' }
  $icon.ShowBalloonTip(4000, $Title, $Text, $kind)
  Start-Sleep -Seconds 4
  $icon.Dispose()
}

if (-not (Test-Path $ConfigFile)) {
  Notify 'Voler' (T 'Voler is not set up on this computer. Run install.cmd again.' 'O Voler não está configurado neste computador. Rode o install.cmd de novo.') $true
  exit 1
}
$cfg = Get-Content $ConfigFile -Raw | ConvertFrom-Json
# The credential is encrypted with Windows (DPAPI): only this Windows user on this computer can read it.
$secure = ConvertTo-SecureString $cfg.token
$token = [System.Net.NetworkCredential]::new('', $secure).Password
$server = $cfg.server.TrimEnd('/')
$maxBytes = 50MB

[System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
$http = New-Object System.Net.Http.HttpClient
$http.Timeout = [TimeSpan]::FromMinutes(5)
$http.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $token)

function Read-Answer($response) {
  $body = $response.Content.ReadAsStringAsync().Result
  $json = $null
  try { $json = $body | ConvertFrom-Json } catch {}
  if ($response.IsSuccessStatusCode) { return $json }
  $code = [int]$response.StatusCode
  $msg = if ($json -and $json.error) { $json.error } else { (T "server answered $code" "o servidor respondeu $code") }
  if ($code -eq 401) { $msg = (T 'This computer is no longer connected (the credential was revoked). Run install.cmd again.' 'Este computador não está mais conectado (a credencial foi revogada). Rode o install.cmd de novo.') }
  throw $msg
}

function Send-File([string]$Path, [string]$Name) {
  $info = Get-Item -LiteralPath $Path
  if ($info.PSIsContainer) { throw (T "$($info.Name) is a folder. Send the files inside it." "$($info.Name) é uma pasta. Envie os arquivos de dentro dela.") }
  if ($info.Length -gt $maxBytes) { throw (T "$($info.Name) is larger than 50 MB." "$($info.Name) passa de 50 MB.") }
  if (-not $Name) { $Name = $info.Name }
  $form = New-Object System.Net.Http.MultipartFormDataContent
  $stream = [System.IO.File]::OpenRead($info.FullName)
  try {
    $part = New-Object System.Net.Http.StreamContent($stream)
    $part.Headers.ContentType = New-Object System.Net.Http.Headers.MediaTypeHeaderValue('application/octet-stream')
    $form.Add($part, 'file', $Name)
    return Read-Answer ($http.PostAsync("$server/api/files?source=windows", $form).Result)
  } finally {
    $stream.Dispose()
    $form.Dispose()
  }
}

function Send-Text([string]$Text) {
  $json = @{ text = $Text; source = 'windows' } | ConvertTo-Json -Compress
  $content = New-Object System.Net.Http.StringContent($json, [System.Text.Encoding]::UTF8, 'application/json')
  return Read-Answer ($http.PostAsync("$server/api/ingest", $content).Result)
}

$sent = 0
$errors = @()
try {
  if ($Clipboard) {
    if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
      $Paths = @([System.Windows.Forms.Clipboard]::GetFileDropList())
    } elseif ([System.Windows.Forms.Clipboard]::ContainsImage()) {
      $img = [System.Windows.Forms.Clipboard]::GetImage()
      $tmp = Join-Path $env:TEMP ("voler-" + [guid]::NewGuid() + '.png')
      $img.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
      try { Send-File $tmp ((T 'Screenshot ' 'Print ') + (Get-Date -Format 'yyyy-MM-dd HH-mm') + '.png') | Out-Null; $sent++ }
      finally { Remove-Item $tmp -ErrorAction SilentlyContinue }
    } elseif ([System.Windows.Forms.Clipboard]::ContainsText()) {
      $text = [System.Windows.Forms.Clipboard]::GetText()
      if ($text -match 'https?://') {
        $r = Send-Text $text
        $sent += @($r.saved).Count
      } else {
        $tmp = Join-Path $env:TEMP ("voler-" + [guid]::NewGuid() + '.txt')
        [System.IO.File]::WriteAllText($tmp, $text, (New-Object System.Text.UTF8Encoding($false)))
        try { Send-File $tmp ((T 'Note ' 'Nota ') + (Get-Date -Format 'yyyy-MM-dd HH-mm') + '.txt') | Out-Null; $sent++ }
        finally { Remove-Item $tmp -ErrorAction SilentlyContinue }
      }
    } else {
      throw (T 'The clipboard is empty. Copy a link, text, an image or files first.' 'A área de transferência está vazia. Copie um link, um texto, uma imagem ou arquivos antes.')
    }
  }
  foreach ($p in $Paths) {
    if (-not $p) { continue }
    try { Send-File $p | Out-Null; $sent++ }
    catch { $errors += "$(Split-Path $p -Leaf): $($_.Exception.Message)" }
  }
} catch {
  $errors += $_.Exception.Message
} finally {
  $http.Dispose()
}

if ($errors.Count) {
  Notify (T 'Voler: not saved' 'Voler: não salvei') ($errors -join "`n") $true
  exit 1
}
if ($sent -eq 0) { Notify 'Voler' (T 'Nothing to send.' 'Nada para enviar.') $true; exit 1 }
$what = if ($sent -eq 1) { (T '1 item' '1 item') } else { (T "$sent items" "$sent itens") }
Notify 'Voler' (T "Saved $what. Reading it now." "Salvei $what. Lendo agora.")
