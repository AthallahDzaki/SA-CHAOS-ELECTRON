param(
    [string]$PesSourceDir = "D:\PES 21 CHAOS",
    [string]$OutDir = "$PSScriptRoot\..\pes-sidecars",
    [string]$Products = "pes6,pes13,pes21"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $PesSourceDir)) {
    Write-Error "Folder sumber PES tidak ditemukan: $PesSourceDir"
    exit 1
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDirResolved = (Resolve-Path $OutDir).Path
$BuilderScript = Join-Path $PSScriptRoot "build_pes_sidecars_native.py"

Write-Host "Building NATIVE C (Cython + MSVC /O2) PES sidecar EXEs + plaintext leak audit..." -ForegroundColor Cyan
Write-Host "Source   : $PesSourceDir"
Write-Host "Output   : $OutDirResolved"
Write-Host "Products : $Products"

python $BuilderScript --source $PesSourceDir --out $OutDirResolved --products $Products
if ($LASTEXITCODE -ne 0) {
    throw "Native Cython build atau audit keamanan gagal (exit code $LASTEXITCODE)"
}

Write-Host "`nSelesai! Sidecar Native C (0 leaks) siap di-upload ke S3 di: $OutDirResolved" -ForegroundColor Green
