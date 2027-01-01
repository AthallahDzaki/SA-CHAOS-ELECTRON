param(
    [string]$SourceExe = "C:\SA-Chaos\Downhill\SA_CHAOS_DOWNHILL.exe",
    [string]$OutDir = "$PSScriptRoot\..\downhill-sidecars"
)

$ErrorActionPreference = "Stop"

$fileName = [System.IO.Path]::GetFileName($SourceExe)
if ($fileName -imatch "(^|[_-])uji(\.exe)?$" -or $fileName.ToLower().Contains("downhill_uji")) {
    throw "DITOLAK: $fileName adalah EXE uji (tanpa pemeriksaan lisensi) dan tidak boleh disalin."
}

if (-not (Test-Path $SourceExe)) {
    throw "EXE rilis Downhill tidak ditemukan: $SourceExe. Bangun dulu lewat C:\SA-Chaos\Downhill\sidecar\build.bat"
}

$bytes = [System.IO.File]::ReadAllBytes($SourceExe)
$markerUtf16 = [System.Text.Encoding]::Unicode.GetBytes("--tanpa-token")
$markerUtf8 = [System.Text.Encoding]::UTF8.GetBytes("--tanpa-token")

function Test-ContainsBytes([byte[]]$haystack, [byte[]]$needle) {
    if ($needle.Length -eq 0 -or $haystack.Length -lt $needle.Length) { return $false }
    $limit = $haystack.Length - $needle.Length
    for ($i = 0; $i -le $limit; $i++) {
        $match = $true
        for ($j = 0; $j -lt $needle.Length; $j++) {
            if ($haystack[$i + $j] -ne $needle[$j]) { $match = $false; break }
        }
        if ($match) { return $true }
    }
    return $false
}

if ((Test-ContainsBytes $bytes $markerUtf16) -or (Test-ContainsBytes $bytes $markerUtf8)) {
    throw "DITOLAK: Biner $SourceExe mengandung flag build uji (--tanpa-token / SIDECAR_UJI). Bangun versi rilis tanpa argumen 'uji'."
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDirResolved = (Resolve-Path $OutDir).Path

# Pastikan tidak ada EXE uji yang tersisa di folder output
Get-ChildItem -Path $OutDirResolved -Filter "*UJI*" -ErrorAction SilentlyContinue | ForEach-Object {
    throw "DITOLAK: File uji ditemukan di folder rilis: $($_.FullName). Hapus dulu sebelum stage."
}

$destExe = Join-Path $OutDirResolved "SA_CHAOS_DOWNHILL.exe"
Copy-Item -Path $SourceExe -Destination $destExe -Force

$sha256 = (Get-FileHash -Path $destExe -Algorithm SHA256).Hash.ToLower()
$size = (Get-Item $destExe).Length

Write-Host "Downhill sidecar rilis disalin ke: $destExe" -ForegroundColor Green
Write-Host "SHA-256 : $sha256"
Write-Host "Size    : $size bytes"
