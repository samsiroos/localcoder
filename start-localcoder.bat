@echo off
setlocal
cd /d "%~dp0"

where node.exe >nul 2>nul
if errorlevel 1 (
  echo [LocalCoder] Node.js 20 or newer is required.
  echo Install Node.js, then run this file again.
  pause
  exit /b 1
)

if not exist "tools\llama.cpp\llama-server.exe" (
  echo [LocalCoder] Missing tools\llama.cpp\llama-server.exe
  echo Copy the complete LocalCoder folder, including the tools directory.
  pause
  exit /b 1
)

echo.
echo [LocalCoder] Select the model to load:
echo   1. Qwen2.5-Coder 3B Instruct Q4_K_M ^(recommended, about 1.93 GB^)
echo   2. Qwen2.5-Coder 1.5B Instruct Q4_K_M ^(lower-memory option, about 1 GB^)
echo.
choice /C 12 /N /M "Enter 1 or 2: "
if errorlevel 2 goto select_model_1_5b
goto select_model_3b

:select_model_1_5b
set "MODEL_NAME=Qwen2.5-Coder 1.5B Instruct Q4_K_M"
set "MODEL_FILE=qwen2.5-coder-1.5b-instruct-q4_k_m.gguf"
set "MODEL_URL=https://huggingface.co/bartowski/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/main/Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf"
goto model_selected

:select_model_3b
set "MODEL_NAME=Qwen2.5-Coder 3B Instruct Q4_K_M"
set "MODEL_FILE=Qwen2.5-Coder-3B-Instruct-Q4_K_M.gguf"
set "MODEL_URL=https://huggingface.co/bartowski/Qwen2.5-Coder-3B-Instruct-GGUF/resolve/main/Qwen2.5-Coder-3B-Instruct-Q4_K_M.gguf"

:model_selected
set "MODEL_REL=models/%MODEL_FILE%"

if not exist "%MODEL_REL%" (
  echo [LocalCoder] Selected model is missing. Downloading %MODEL_NAME%...
  if not exist "models" mkdir "models"
  curl.exe --fail --location --retry 3 --output "%MODEL_REL%.tmp" "%MODEL_URL%"
  if errorlevel 1 (
    echo [LocalCoder] Model download failed. Check your internet connection and run this file again.
    if exist "%MODEL_REL%.tmp" del "%MODEL_REL%.tmp"
    pause
    exit /b 1
  )
  move /y "%MODEL_REL%.tmp" "%MODEL_REL%" >nul
  if errorlevel 1 (
    echo [LocalCoder] Could not install the downloaded model in the models directory.
    pause
    exit /b 1
  )
  echo [LocalCoder] %MODEL_NAME% downloaded successfully.
) else (
  echo [LocalCoder] Using existing model: %MODEL_REL%
)

powershell.exe -NoProfile -Command "try { Invoke-RestMethod -TimeoutSec 2 -Uri 'http://127.0.0.1:11436/api/status' | Out-Null; exit 0 } catch { exit 1 }"
if errorlevel 1 goto configure_server

echo [LocalCoder] Loading %MODEL_NAME%...
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; $base='http://127.0.0.1:11436'; $model='%MODEL_REL%'; try { Invoke-RestMethod -Method Post -TimeoutSec 10 -Uri ($base + '/api/model/unload') | Out-Null; $deadline=(Get-Date).AddSeconds(30); do { Start-Sleep -Seconds 2; $status=Invoke-RestMethod -TimeoutSec 5 -Uri ($base + '/api/status') } while ($status.ready -and (Get-Date) -lt $deadline); if ($status.ready) { throw 'The currently loaded model did not stop.' }; Invoke-RestMethod -Method Post -TimeoutSec 10 -ContentType 'application/json' -Uri ($base + '/api/model/load') -Body (@{ modelPath=$model } | ConvertTo-Json -Compress) | Out-Null; $deadline=(Get-Date).AddMinutes(5); do { Start-Sleep -Seconds 2; $status=Invoke-RestMethod -TimeoutSec 5 -Uri ($base + '/api/status'); if ($status.ready -and $status.config.modelPath -eq $model) { Write-Output ('[LocalCoder] ' + '%MODEL_NAME%' + ' is loaded and ready.'); exit 0 } } while ((Get-Date) -lt $deadline); throw ('%MODEL_NAME%' + ' did not become ready within 5 minutes.') } catch { Write-Error $_; exit 1 }"
if errorlevel 1 (
  echo [LocalCoder] Could not load %MODEL_NAME%.
  pause
  exit /b 1
)
echo You can open VS Code and use the LocalCoder panel.
echo Run stop-localcoder.bat when you want to stop the service.
pause
exit /b 0

:configure_server
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; $configPath=Join-Path (Get-Location) '.localcoder\config.json'; New-Item -ItemType Directory -Force -Path (Split-Path $configPath) | Out-Null; if (Test-Path $configPath) { $config=Get-Content -Raw $configPath | ConvertFrom-Json } else { $config=[pscustomobject]@{} }; $config | Add-Member -NotePropertyName modelPath -NotePropertyValue '%MODEL_REL%' -Force; $config | Add-Member -NotePropertyName autoLoadModel -NotePropertyValue $true -Force; [System.IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 20), [System.Text.UTF8Encoding]::new($false))"
if errorlevel 1 (
  echo [LocalCoder] Could not configure %MODEL_NAME%.
  pause
  exit /b 1
)

:start_server
echo [LocalCoder] Starting offline AI server with %MODEL_NAME%...
echo [LocalCoder] Keep this window open. Press Ctrl+C to stop.
echo [LocalCoder] You can also run stop-localcoder.bat from another window.
echo.
node server\index.js
echo.
echo [LocalCoder] Server stopped.
pause
