# Reads "Your Kills" and "Kill Assists" off Hunt's Last Mission Statistics page.
# Uses Windows' built-in text recognition (OCR). The screen grab stays in memory and is never saved.
#
# Server mode (used by server.js): prints READY, then answers each "read" line on stdin with one line:
#   OK <kills> <assists> | <what was read>
#   NONE <what was found>          (page not readable yet, e.g. still loading)
#   BLACK                          (the screen grab is black: Hunt in exclusive fullscreen)
#   ERR <message>
# Test mode:  powershell -File last-mission-read.ps1 -Image shot.png [-ShowWords]
param([string]$Image = '', [switch]$ShowWords)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing, System.Windows.Forms, System.Runtime.WindowsRuntime
Add-Type @'
using System.Runtime.InteropServices;
public static class KdaDpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }
'@
[void][KdaDpi]::SetProcessDPIAware()
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]

$asTaskGeneric = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
function Wait-Op($op, [Type]$type) {
  $task = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
  [void]$task.Wait(-1)
  $task.Result
}

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('en-US'))
if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if (-not $engine) { Write-Output 'ERR no Windows OCR language installed'; exit 1 }

# The stat row sits between about 45% and 85% of the screen height in every layout seen so far
# (full 16:9, 16:9 inside a stretched 4:3 picture, stream frame around the game).
function Get-Band([System.Drawing.Bitmap]$src) {
  $y = [int]($src.Height * 0.40); $h = [int]($src.Height * 0.45)
  $src.Clone([System.Drawing.Rectangle]::new(0, $y, $src.Width, $h), $src.PixelFormat)
}

function Test-Black([System.Drawing.Bitmap]$bmp) {
  for ($i = 1; $i -le 8; $i++) { for ($j = 1; $j -le 8; $j++) {
    $p = $bmp.GetPixel([int]($bmp.Width * $i / 9), [int]($bmp.Height * $j / 9))
    if (($p.R + $p.G + $p.B) -gt 24) { return $false }
  } }
  $true
}

# OCR on a bitmap, scaled so the text is big enough; returns words with their boxes
function Read-Words([System.Drawing.Bitmap]$bmp, [double]$fixedScale = 0) {
  $scale = if ($fixedScale -gt 0) { $fixedScale } else { [Math]::Max(1.0, 2000.0 / $bmp.Width) }
  $w = [int]($bmp.Width * $scale); $h = [int]($bmp.Height * $scale)
  $big = [System.Drawing.Bitmap]::new($w, $h)
  $g = [System.Drawing.Graphics]::FromImage($big)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.DrawImage($bmp, 0, 0, $w, $h); $g.Dispose()
  $ms = New-Object System.IO.MemoryStream
  $big.Save($ms, [System.Drawing.Imaging.ImageFormat]::Bmp); $big.Dispose()
  [void]$ms.Seek(0, 'Begin')
  $ras = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($ms)
  $dec = Wait-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $sb = Wait-Op ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $res = Wait-Op ($engine.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult])
  $sb.Dispose(); $ms.Dispose()
  $words = @()
  $lineNo = 0
  foreach ($line in $res.Lines) {
    $lineNo++
    foreach ($wd in $line.Words) {
      $r = $wd.BoundingRect
      $words += [pscustomobject]@{ T = $wd.Text; X = $r.X; Y = $r.Y; W = $r.Width; H = $r.Height; L = $lineNo }
    }
  }
  ,$words
}

function Get-Norm([string]$t) { (($t.ToLower() -replace '[^a-z0-9|!]', '') -replace '[1|!]', 'l') -replace '0', 'o' }

# find a label such as "Your Kills" (OCR may also glue the two words together)
function Find-Label($words, [string]$pattern) {
  foreach ($ln in ($words | ForEach-Object { $_.L } | Select-Object -Unique)) {
    $lw = @($words | Where-Object { $_.L -eq $ln })
    for ($i = 0; $i -lt $lw.Count; $i++) {
      foreach ($n in 1, 2) {
        if ($i + $n -gt $lw.Count) { continue }
        $part = @($lw[$i..($i + $n - 1)])
        $joined = ($part | ForEach-Object { Get-Norm $_.T }) -join ''
        if ($joined -match $pattern) {
          $x1 = ($part | Measure-Object X -Minimum).Minimum
          $x2 = ($part | ForEach-Object { $_.X + $_.W } | Measure-Object -Maximum).Maximum
          $y1 = ($part | Measure-Object Y -Minimum).Minimum
          $y2 = ($part | ForEach-Object { $_.Y + $_.H } | Measure-Object -Maximum).Maximum
          return [pscustomobject]@{ X = $x1; W = $x2 - $x1; Y = $y1; H = $y2 - $y1 }
        }
      }
    }
  }
  $null
}

# Windows OCR often skips a lone digit, so read the spot under the label on its own:
# cut it out, turn it into black text on white, enlarge it, and repeat it three times side by side
# ("0" becomes "0  0  0", which OCR reads reliably). The most common reading wins.
function Read-Zoomed([System.Drawing.Bitmap]$band, $label, [double]$scale) {
  $x = [int](($label.X - 0.3 * $label.W) / $scale); $w = [int]((1.6 * $label.W) / $scale)
  $y = [int](($label.Y + $label.H * 1.05) / $scale); $h = [int]((1.9 * $label.H) / $scale)
  $x = [Math]::Max(0, $x); $y = [Math]::Max(0, $y)
  $w = [Math]::Min($w, $band.Width - $x); $h = [Math]::Min($h, $band.Height - $y)
  if ($w -lt 4 -or $h -lt 4) { return $null }
  $cut = $band.Clone([System.Drawing.Rectangle]::new($x, $y, $w, $h), $band.PixelFormat)
  # find the bright text pixels and keep only the box around them
  $minX = $w; $maxX = -1; $minY = $h; $maxY = -1
  for ($i = 0; $i -lt $w; $i++) { for ($j = 0; $j -lt $h; $j++) {
    $p = $cut.GetPixel($i, $j)
    if (($p.R + $p.G + $p.B) / 3 -gt 120) {
      if ($i -lt $minX) { $minX = $i }; if ($i -gt $maxX) { $maxX = $i }
      if ($j -lt $minY) { $minY = $j }; if ($j -gt $maxY) { $maxY = $j }
    }
  } }
  if ($maxX -lt 0) { $cut.Dispose(); return $null }
  # glyph box with a small margin, as dark text on white (grey levels kept so edges stay smooth)
  $m = 2
  $gx = [Math]::Max(0, $minX - $m); $gy = [Math]::Max(0, $minY - $m)
  $gw = [Math]::Min($w - $gx, $maxX - $minX + 1 + 2 * $m); $gh = [Math]::Min($h - $gy, $maxY - $minY + 1 + 2 * $m)
  $glyph = [System.Drawing.Bitmap]::new($gw, $gh)
  for ($i = 0; $i -lt $gw; $i++) { for ($j = 0; $j -lt $gh; $j++) {
    $p = $cut.GetPixel($gx + $i, $gy + $j)
    $v = [int](($p.R + $p.G + $p.B) / 3)
    $v = [Math]::Max(0, [Math]::Min(255, 255 - [int](($v - 40) * 255 / 160)))  # stretch contrast, invert
    $glyph.SetPixel($i, $j, [System.Drawing.Color]::FromArgb($v, $v, $v))
  } }
  $cut.Dispose()
  $zoom = 80.0 / $gh  # text about 80 px tall
  $zw = [int]($gw * $zoom); $zh = [int]($gh * $zoom)
  # three spacings between the copies; OCR splits or joins them differently, the most common reading wins
  $votes = @{}; $raws = @()
  foreach ($spacing in 0.1, 0.6, 1.0) {
    $gap = [int]($zh * $spacing); $pad = 40
    $out = [System.Drawing.Bitmap]::new(3 * $zw + 2 * $gap + 2 * $pad, $zh + 2 * $pad)
    $g = [System.Drawing.Graphics]::FromImage($out); $g.Clear([System.Drawing.Color]::White)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    for ($c = 0; $c -lt 3; $c++) { $g.DrawImage($glyph, $pad + $c * ($zw + $gap), $pad, $zw, $zh) }
    $g.Dispose()
    if ($env:KDA_LASTSTATS_DEBUG_DIR) { $out.Save((Join-Path $env:KDA_LASTSTATS_DEBUG_DIR ('zoom_{0}_{1}.png' -f [int]$label.X, $spacing))) }  # test runs only
    $words = Read-Words $out 1.0
    $out.Dispose()
    $raws += (($words | ForEach-Object { $_.T }) -join ' ')
    foreach ($wd in $words) {
      $t = $wd.T
      # the three copies can come back glued together, e.g. "ooo" or "121212"
      if ($t.Length -ge 3 -and $t.Length % 3 -eq 0) { $n = $t.Length / 3; if ($t -eq ($t.Substring(0, $n) * 3)) { $t = $t.Substring(0, $n) } }
      $d = Convert-Digits $t
      if ($null -ne $d) { $votes[$d] = 1 + [int]$votes[$d] }
    }
  }
  $glyph.Dispose()
  $raw = ($raws | Where-Object { $_ }) -join ' / '
  if (-not $votes.Count) { return [pscustomobject]@{ Value = $null; Raw = $raw } }
  $top = @($votes.GetEnumerator() | Sort-Object Value -Descending)
  # a tie between two different readings is not trusted
  if ($top.Count -gt 1 -and $top[0].Value -eq $top[1].Value) { return [pscustomobject]@{ Value = $null; Raw = $raw } }
  [pscustomobject]@{ Value = [int]$top[0].Key; Raw = $raw }
}

# the font's 0 often reads as the letter O, 1 as l or I
function Convert-Digits([string]$t) {
  $d = $t -replace '[OoDQ]', '0' -replace '[Il|!\]]', '1' -replace '[Ss]', '5' -replace 'B', '8' -replace '[Zz]', '2'
  if ($d -match '^\d{1,2}$') { return [int]$d }
  $null
}

# the number printed right under a label
function Find-Number($words, $label) {
  if (-not $label) { return $null }
  $cx = $label.X + $label.W / 2; $bottom = $label.Y + $label.H
  $best = $null
  foreach ($w in $words) {
    $wx = $w.X + $w.W / 2; $wy = $w.Y + $w.H / 2
    if ($wy -le $bottom -or $wy -gt $bottom + 3 * $label.H) { continue }
    if ([Math]::Abs($wx - $cx) -gt [Math]::Max($label.W * 0.6, $label.H * 2)) { continue }
    if (-not $best -or $w.Y -lt $best.Y) { $best = $w }
  }
  if (-not $best) { return $null }
  [pscustomobject]@{ Value = (Convert-Digits $best.T); Raw = $best.T }
}

function Read-Stats([System.Drawing.Bitmap]$screen) {
  $band = Get-Band $screen
  try {
    if (Test-Black $band) { return 'BLACK' }
    $words = Read-Words $band
    if ($ShowWords) { $words | ForEach-Object { '  "{0}" x{1:0} y{2:0} w{3:0} h{4:0}' -f $_.T, $_.X, $_.Y, $_.W, $_.H } | Write-Host }
    $kl = Find-Label $words '^yourk[il]+s$'
    $al = Find-Label $words '^k[il]+as+[il]sts?$'
    $scale = [Math]::Max(1.0, 2000.0 / $band.Width)
    $k = Find-Number $words $kl
    if ($kl -and (-not $k -or $null -eq $k.Value)) { $k = Read-Zoomed $band $kl $scale }
    $a = Find-Number $words $al
    if ($al -and (-not $a -or $null -eq $a.Value)) { $a = Read-Zoomed $band $al $scale }
    $kText = if ($k) { $k.Raw } elseif ($kl) { '(no number)' } else { '(label not found)' }
    $aText = if ($a) { $a.Raw } elseif ($al) { '(no number)' } else { '(label not found)' }
    $seen = "Your Kills=$kText Kill Assists=$aText"
    if ($k -and $a -and $null -ne $k.Value -and $null -ne $a.Value) { return "OK $($k.Value) $($a.Value) | $seen" }
    "NONE $seen"
  } finally { $band.Dispose() }
}

function Get-Screen {
  if ($env:KDA_LASTSTATS_TEST_IMAGE) { return [System.Drawing.Bitmap]::new($env:KDA_LASTSTATS_TEST_IMAGE) }
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = [System.Drawing.Bitmap]::new($b.Width, $b.Height)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size); $g.Dispose()
  $bmp
}

if ($Image) {
  $bmp = [System.Drawing.Bitmap]::new($Image)
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $out = Read-Stats $bmp
  Write-Output "$out   ($($bmp.Width)x$($bmp.Height), $($sw.ElapsedMilliseconds) ms)"
  $bmp.Dispose()
  exit 0
}

Write-Output 'READY'
while ($null -ne ($cmd = [Console]::In.ReadLine())) {
  if ($cmd -eq 'quit') { break }
  if ($cmd -ne 'read') { continue }
  try {
    $bmp = Get-Screen
    try { Write-Output (Read-Stats $bmp) } finally { $bmp.Dispose() }
  } catch { Write-Output ('ERR ' + ($_.Exception.Message -replace '\s+', ' ')) }
}
