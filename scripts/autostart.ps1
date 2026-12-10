<#
.SYNOPSIS
  Автозапуск NetMap при входе в Windows (Планировщик заданий, без прав администратора).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 -DryRun     # только проверить, ничего не менять
  powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 -Install    # включить и сразу запустить
  powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 -Status     # работает ли
  powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 -Uninstall  # выключить и убрать
#>
param(
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$Status,
    [switch]$DryRun,
    [int]$Port = 8080
)

$ErrorActionPreference = 'Stop'
$TaskName = 'NetMap'
$Root = Split-Path -Parent $PSScriptRoot
$LogFile = 'data\netmap.log'
$User = "$env:USERDOMAIN\$env:USERNAME"

function Say($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }
function Ok($text) { Say "  [ок] $text" 'Green' }
function Bad($text) { Say "  [!] $text" 'Yellow' }

function Find-Pythonw {
    $py = Get-Command python -ErrorAction SilentlyContinue
    if (-not $py) { return $null }
    if ($py.Source -like '*\WindowsApps\*') { return 'store' }   # заглушка Microsoft Store, не настоящий Python
    $pyw = Join-Path (Split-Path $py.Source) 'pythonw.exe'
    if (Test-Path $pyw) { return $pyw }
    return $null
}

# Проверки перед установкой. Значения из .env на экран не выводятся.
function Test-Ready {
    $ok = $true
    Say 'Проверка:'
    $pyw = Find-Pythonw
    if ($pyw -eq 'store') { Bad 'python — это заглушка Microsoft Store. Установите Python 3.10+ с python.org'; $ok = $false }
    elseif (-not $pyw) { Bad 'Не найден pythonw.exe рядом с python. Установите Python 3.10+ с python.org'; $ok = $false }
    else {
        $ver = & (Join-Path (Split-Path $pyw) 'python.exe') -c "import sys; print('%d.%d' % sys.version_info[:2])"
        if ([version]$ver -lt [version]'3.10') { Bad "Python $ver — нужен 3.10 или новее"; $ok = $false }
        else { Ok "Python $ver ($pyw)" }
    }
    $envPath = Join-Path $Root '.env'
    if (-not (Test-Path $envPath)) {
        Bad 'Нет файла .env. Скопируйте .env.example в .env и заполните (см. README.md)'
        $ok = $false
    } else {
        $vals = @{}
        foreach ($line in Get-Content $envPath -Encoding UTF8) {
            if ($line -match '^\s*([A-Z_]+)\s*=\s*(.*?)\s*$') { $vals[$Matches[1]] = $Matches[2] }
        }
        if ($vals['PANEL_PIN'] -match '^\d{4,8}$') { Ok 'PIN панели задан' }
        else { Bad 'В .env нет PANEL_PIN (4–8 цифр). Он обязателен: панель будет открыта для домашней сети'; $ok = $false }
        if ($vals['ROUTER_PASSWORD']) { Ok 'Пароль роутера задан' }
        else { Bad 'В .env пустой ROUTER_PASSWORD — без него NetMap не подключится к роутеру'; $ok = $false }
    }
    return @{ Ok = $ok; Pythonw = $pyw }
}

function Get-LanAddresses {
    # Адреса этого ПК в домашней сети (только чтение настроек, сеть не сканируется)
    Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -match '^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)' -and $_.AddressState -eq 'Preferred' } |
        Select-Object -ExpandProperty IPAddress
}

function Test-Panel {
    try {
        $r = Invoke-WebRequest "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 3
        return $r.StatusCode -eq 200
    } catch { return $false }
}

function Show-Log {
    $path = Join-Path $Root $LogFile
    if (Test-Path $path) {
        Say "Последние строки журнала ($LogFile):"
        Get-Content $path -Encoding UTF8 -Tail 5 | ForEach-Object { Say "  $_" }
    }
}

$arguments = "-m netmap --host 0.0.0.0 --port $Port --log-file $LogFile"

if ($DryRun -or $Install) {
    $check = Test-Ready
    Say ''
    Say 'Будет создано задание Планировщика:'
    Say "  имя:        $TaskName"
    Say "  когда:      при входе пользователя $User (через 30 с, чтобы успела подняться сеть)"
    Say "  программа:  $(if ($check.Pythonw -and $check.Pythonw -ne 'store') { $check.Pythonw } else { 'pythonw.exe' })"
    Say "  аргументы:  $arguments"
    Say "  папка:      $Root"
    Say '  при сбое:   перезапуск до 3 раз с интервалом 1 мин; без ограничения времени работы'
    if ($DryRun) { Say ''; Say 'Пробный режим: ничего не изменено.' 'Cyan'; exit 0 }
    if (-not $check.Ok) { Say ''; Say 'Исправьте пункты, отмеченные [!], и запустите снова.' 'Yellow'; exit 1 }

    $action = New-ScheduledTaskAction -Execute $check.Pythonw -Argument $arguments -WorkingDirectory $Root
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $User
    $trigger.Delay = 'PT30S'
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
        -MultipleInstances IgnoreNew -StartWhenAvailable
    $principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
        -Principal $principal -Description 'NetMap — карта домашней сети (веб-панель)' -Force | Out-Null
    Ok 'Задание создано'

    Start-ScheduledTask -TaskName $TaskName
    Say 'Запускаю NetMap…'
    $up = $false
    for ($i = 0; $i -lt 15 -and -not $up; $i++) { Start-Sleep -Seconds 1; $up = Test-Panel }
    if ($up) {
        Ok "Панель работает: http://127.0.0.1:$Port"
        foreach ($ip in Get-LanAddresses) { Say "  с телефона (в домашнем Wi-Fi): http://${ip}:$Port" }
        Say ''
        Say 'Если Windows спросит про брандмауэр для Python — разрешите только «Частные сети».' 'Cyan'
    } else {
        Bad 'Панель не ответила. Посмотрите журнал:'
        Show-Log
        exit 1
    }
    exit 0
}

if ($Uninstall) {
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $t) { Say 'Автозапуск не был включён.'; exit 0 }
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Ok 'Автозапуск выключен, NetMap остановлен. База и журнал в папке data\ остались.'
    exit 0
}

if ($Status) {
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $t) { Say 'Автозапуск не включён. Включить: scripts\autostart.ps1 -Install' }
    else {
        $info = Get-ScheduledTaskInfo -TaskName $TaskName
        Say "Задание: $($t.State); последний запуск: $($info.LastRunTime); код результата: $($info.LastTaskResult)"
    }
    if (Test-Panel) { Ok "Панель отвечает: http://127.0.0.1:$Port" } else { Bad "Панель на порту $Port не отвечает" }
    Show-Log
    exit 0
}

Get-Help $PSCommandPath -Examples
