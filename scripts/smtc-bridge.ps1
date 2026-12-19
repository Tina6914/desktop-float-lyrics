# ============================================================
# SMTC 桥接脚本（阶段 1）
# 通过 WinRT 读取 Windows 系统媒体会话，按行输出 JSON 到 stdout
# 由 Electron 主进程 spawn 常驻运行
# ============================================================

$ErrorActionPreference = 'Stop'

$utf8 = New-Object System.Text.UTF8Encoding $false
$stdout = [Console]::OpenStandardOutput()

function Write-JsonLine {
    param($Data)
    try {
        $json = $Data | ConvertTo-Json -Compress -Depth 6
    } catch {
        return
    }
    $bytes = $utf8.GetBytes($json + "`n")
    $stdout.Write($bytes, 0, $bytes.Length)
    $stdout.Flush()
}

function Fail-AndExit {
    param([string]$Message)
    Write-JsonLine @{ event = 'error'; message = $Message }
    exit 1
}

# ---------- 加载 WinRT 互操作程序集 ----------
try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
} catch {
    Fail-AndExit '当前 PowerShell 缺少 System.Runtime.WindowsRuntime，无法读取 SMTC。'
}

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

if ($null -eq $asTaskGeneric) {
    Fail-AndExit '无法定位 AsTask 泛型方法，WinRT 环境异常。'
}

function Await {
    param($Operation, [Type]$ResultType)
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($Operation))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
}

# ---------- 加载 Windows.Media.Control 类型 ----------
try {
    $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
    $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
    $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionPlaybackInfo, Windows.Media.Control, ContentType = WindowsRuntime]
    $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionTimelineProperties, Windows.Media.Control, ContentType = WindowsRuntime]
} catch {
    Fail-AndExit '无法加载 Windows.Media.Control，需要 Windows 10 1809 及以上版本。'
}

$managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]
$mediaType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties]

# ---------- 获取会话管理器 ----------
function Get-SessionManager {
    try {
        $m = Await ($managerType::RequestAsync()) $managerType
        return $m
    } catch {
        return $null
    }
}

$manager = Get-SessionManager
if ($null -eq $manager) {
    Fail-AndExit 'SMTC RequestAsync 失败，无法获取媒体会话管理器。'
}

# ---------- 主循环 ----------
$lastSignature = ''
$lastTickAt = 0
$consecutiveErrors = 0
# v1.1.3（r9）：记录最近一次上报的播放位置，用于检测拖动进度条造成的位置跳变（拖动不改变会话签名）
$lastReportedPos = -1
# v1.2：跳变阈值按播放状态区分。正常播放时位置每轮询自然前进约 300ms，阈值取 1000ms 才不会每轮都触发上报；
# 暂停等非播放状态下播放器不会自行推进，位置变化只可能来自拖动，阈值取 100ms 即可即时同步
$jumpThresholdPlayingMs = 1000
$jumpThresholdPausedMs = 100

while ($true) {
    $session = $null
    try {
        $session = $manager.GetCurrentSession()
    } catch {
        $session = $null
    }

    if ($null -eq $session) {
        if ($lastSignature -ne 'none') {
            Write-JsonLine @{ event = 'none' }
            $lastSignature = 'none'
        }
        $consecutiveErrors = 0
        Start-Sleep -Milliseconds 300
        continue
    }

    try {
        $media = Await ($session.TryGetMediaPropertiesAsync()) $mediaType

        $title = ''
        $artist = ''
        $album = ''
        if ($null -ne $media) {
            if ($null -ne $media.Title) { $title = [string]$media.Title }
            if ($null -ne $media.Artist) { $artist = [string]$media.Artist }
            if ($null -ne $media.AlbumTitle) { $album = [string]$media.AlbumTitle }
        }

        $status = 'stopped'
        try {
            $playback = $session.GetPlaybackInfo()
            if ($null -ne $playback) {
                $status = $playback.PlaybackStatus.ToString().ToLowerInvariant()
            }
        } catch {
            $status = 'stopped'
        }

        $positionMs = 0.0
        $durationMs = 0.0
        $lastUpdatedMs = 0
        try {
            $timeline = $session.GetTimelineProperties()
            if ($null -ne $timeline) {
                $positionMs = $timeline.Position.TotalMilliseconds
                $durationMs = ($timeline.EndTime - $timeline.StartTime).TotalMilliseconds
                try {
                    $lastUpdatedMs = $timeline.LastUpdatedTime.ToUnixTimeMilliseconds()
                } catch {
                    $lastUpdatedMs = 0
                }
            }
        } catch {
            $positionMs = 0.0
            $durationMs = 0.0
        }

        if ($durationMs -lt 0) { $durationMs = 0 }

        $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

        # 播放中按“最后更新时间”补偿进度
        if ($status -eq 'playing' -and $lastUpdatedMs -gt 0) {
            $elapsed = $nowMs - $lastUpdatedMs
            if ($elapsed -gt 0 -and $elapsed -lt 7200000) {
                $positionMs += $elapsed
            }
        }

        if ($positionMs -lt 0) { $positionMs = 0 }
        if ($durationMs -gt 0 -and $positionMs -gt $durationMs) { $positionMs = $durationMs }

        $aumid = ''
        try { $aumid = [string]$session.SourceAppUserModelId } catch { $aumid = '' }

        $signature = "$aumid|$title|$artist|$status"

        if ($signature -ne $lastSignature) {
            Write-JsonLine @{
                event      = 'track'
                aumid      = $aumid
                title      = $title
                artist     = $artist
                album      = $album
                status     = $status
                positionMs = [int][Math]::Round($positionMs)
                durationMs = [int][Math]::Round($durationMs)
                sampleTime = $nowMs
            }
            $lastSignature = $signature
            $lastTickAt = $nowMs
            $lastReportedPos = $positionMs
            $consecutiveErrors = 0
        } elseif ($status -eq 'playing' -and ($nowMs - $lastTickAt) -ge 1000) {
            Write-JsonLine @{
                event      = 'tick'
                positionMs = [int][Math]::Round($positionMs)
                sampleTime = $nowMs
            }
            $lastTickAt = $nowMs
            $lastReportedPos = $positionMs
        } elseif ($lastReportedPos -ge 0) {
            # v1.1.3（r9）：拖动进度条时签名不变，playing / paused 状态下都需把新位置立即上报，否则歌词停留在旧句子
            # v1.2：上报阈值按状态取值——playing 用 1000ms（避免自然播放位移每轮都上报），暂停等非播放态用 100ms
            if ($status -eq 'playing') { $jumpThresholdMs = $jumpThresholdPlayingMs } else { $jumpThresholdMs = $jumpThresholdPausedMs }
            if ([Math]::Abs($positionMs - $lastReportedPos) -ge $jumpThresholdMs) {
                Write-JsonLine @{
                    event      = 'tick'
                    positionMs = [int][Math]::Round($positionMs)
                    sampleTime = $nowMs
                }
                $lastTickAt = $nowMs
                $lastReportedPos = $positionMs
            }
        }
    } catch {
        $consecutiveErrors++
        if ($consecutiveErrors -le 2) {
            Write-JsonLine @{ event = 'error'; message = $_.Exception.Message }
        }
        $lastSignature = ''
        if ($consecutiveErrors -ge 15) {
            $manager = Get-SessionManager
            $consecutiveErrors = 0
        }
    }

    Start-Sleep -Milliseconds 300
}