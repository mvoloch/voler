# Sets up Voler on this Windows computer:
#   - "Voler" in File Explorer's right-click menu, under Send to
#   - a keyboard shortcut (Ctrl+Alt+V by default) that sends what is on the clipboard
# Signs in with your Voler password once and keeps only a revocable credential, encrypted by Windows.
# Run it through install.cmd. To remove everything: install.cmd -Uninstall
param(
  [string]$Server,
  [string]$Hotkey = 'Ctrl+Alt+V',
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$PT = (Get-UICulture).Name -like 'pt*'
function T([string]$en, [string]$pt) { if ($PT) { $pt } else { $en } }

$Dir = Join-Path $env:APPDATA 'Voler'
$SendTo = Join-Path ([Environment]::GetFolderPath('SendTo')) 'Voler.lnk'
$StartMenu = Join-Path ([Environment]::GetFolderPath('Programs')) (T 'Send clipboard to Voler.lnk' 'Enviar área de transferência para o Voler.lnk')

if ($Uninstall) {
  Remove-Item $SendTo, $StartMenu -ErrorAction SilentlyContinue
  Remove-Item $Dir -Recurse -ErrorAction SilentlyContinue
  Write-Host (T 'Voler removed from this computer. Revoke its credential in Voler, More tab, if you like.' 'Voler removido deste computador. Se quiser, revogue a credencial no Voler, aba Mais.')
  exit 0
}

Write-Host ''
Write-Host (T 'Voler for Windows' 'Voler para Windows')
Write-Host ''
if (-not $Server) { $Server = Read-Host (T 'Server address (e.g. https://voler.example.com)' 'Endereço do servidor (ex.: https://voler.seudominio.com)') }
$Server = $Server.Trim().TrimEnd('/')
if ($Server -notmatch '^https?://') { $Server = "https://$Server" }

$secure = Read-Host (T 'Your Voler password (the one from the More tab)' 'Sua senha do Voler (a da aba Mais)') -AsSecureString
$password = [System.Net.NetworkCredential]::new('', $secure).Password

[System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
$body = @{ password = $password; name = (T "Windows on $env:COMPUTERNAME" "Windows no $env:COMPUTERNAME") } | ConvertTo-Json -Compress
try {
  $answer = Invoke-RestMethod -Method Post -Uri "$Server/api/device-token" -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
} catch {
  $code = 0
  if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
  switch ($code) {
    401 { Write-Host (T 'Wrong password. After 5 wrong tries, Voler locks for 15 minutes.' 'Senha incorreta. Depois de 5 erros, o Voler bloqueia por 15 minutos.') -ForegroundColor Red }
    429 { Write-Host (T 'Too many wrong tries. Wait 15 minutes.' 'Muitas tentativas erradas. Espere 15 minutos.') -ForegroundColor Red }
    409 { Write-Host (T 'No password yet. Open Voler, go to More and create one.' 'Ainda não há senha. Abra o Voler, vá em Mais e crie uma.') -ForegroundColor Red }
    404 { Write-Host (T 'This server runs an old Voler version. Update it first.' 'Este servidor está numa versão antiga do Voler. Atualize antes.') -ForegroundColor Red }
    default { Write-Host ((T "Couldn't reach the server: " 'Não consegui falar com o servidor: ') + $_.Exception.Message) -ForegroundColor Red }
  }
  exit 1
} finally {
  $password = $null
}

New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Copy-Item (Join-Path $here 'send.ps1') (Join-Path $Dir 'send.ps1') -Force
Unblock-File (Join-Path $Dir 'send.ps1') -ErrorAction SilentlyContinue
# DPAPI: the credential can only be decrypted by this Windows user on this computer.
$encrypted = ConvertTo-SecureString $answer.token -AsPlainText -Force | ConvertFrom-SecureString
@{ server = $Server; token = $encrypted; id = $answer.id } | ConvertTo-Json | Set-Content (Join-Path $Dir 'config.json') -Encoding UTF8

$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$script = Join-Path $Dir 'send.ps1'
$shell = New-Object -ComObject WScript.Shell

$lnk = $shell.CreateShortcut($SendTo)
$lnk.TargetPath = $ps
$lnk.Arguments = "-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`""
$lnk.IconLocation = "$env:SystemRoot\System32\shell32.dll,43"
$lnk.Description = 'Voler'
$lnk.Save()

# Windows only honors shortcut hotkeys for shortcuts in the Start menu or on the desktop.
$lnk = $shell.CreateShortcut($StartMenu)
$lnk.TargetPath = $ps
$lnk.Arguments = "-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`" -Clipboard"
$lnk.IconLocation = "$env:SystemRoot\System32\shell32.dll,43"
$lnk.Hotkey = $Hotkey
$lnk.WindowStyle = 7
$lnk.Description = 'Voler'
$lnk.Save()

Write-Host ''
Write-Host (T 'Done.' 'Pronto.') -ForegroundColor Green
Write-Host (T '  Files: right-click > Send to > Voler  (Windows 11: Show more options > Send to)' '  Arquivos: clique direito > Enviar para > Voler  (Windows 11: Mostrar mais opções > Enviar para)')
Write-Host ((T '  Anything else: copy it (Ctrl+C), then press ' '  Qualquer outra coisa: copie (Ctrl+C) e aperte ') + $Hotkey)
Write-Host (T '  This computer shows up in Voler, More tab, where you can revoke it.' '  Este computador aparece no Voler, aba Mais, onde dá para revogar.')
