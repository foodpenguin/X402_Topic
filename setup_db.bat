@echo off
:: setup_db.bat - X402 Database Setup Script for Windows
chcp 65001 >nul
echo ==========================================
echo       X402 資料庫設定與初始化腳本
echo ==========================================
echo.

:: 1. 進入 Backend 資料夾 (若當前不在的話)
if exist "Backend" (
    cd Backend
)

:: 2. 確認或建立 .env 檔案
if not exist ".env" (
    echo [INFO] 找不到 .env 檔案，正在從 .env.example 複製...
    copy .env.example .env >nul
    echo [WARN] 請開啟 .env 檔案，並修改其中的 DATABASE_URL 設定。
    echo        預設值: postgresql://postgres:postgres@localhost:5432/x402_db?schema=public
    echo.
    echo 請在修改完成後，按任意鍵繼續...
    pause >nul
) else (
    echo [INFO] 已檢測到 .env 檔案。
    echo [WARN] 請確保其中的 DATABASE_URL 已正確設定。
    set /p CHOICE="是否需要現在修改 .env 檔案？(Y/N): "
    if /I "%CHOICE%"=="Y" (
        echo 正在以記事本開啟 .env...
        notepad .env
        echo 修改完成後，請回到此視窗按任意鍵繼續...
        pause >nul
    )
)

echo.
echo ==========================================
echo 步驟 2/4: 建立資料庫與執行 Migration
echo ==========================================
call npm run db:migrate
if %ERRORLEVEL% neq 0 (
    echo [ERROR] Migration 執行失敗！請檢查資料庫連線與狀態。
    goto :end
)

echo.
echo ==========================================
echo 步驟 3/4: 播種 (Seed) 測試資料
echo ==========================================
call npm run db:seed
if %ERRORLEVEL% neq 0 (
    echo [ERROR] Seed 執行失敗！
    goto :end
)

echo.
echo ==========================================
echo 步驟 4/4: 開啟視覺化管理介面 (Prisma Studio)
echo ==========================================
echo 正在開啟 Prisma Studio 網頁介面...
echo (提示: 請在結束使用後，關閉命令提示字元或按下 Ctrl+C 結束 Prisma Studio)
call npm run db:studio

:end
echo.
echo 腳本執行結束。
pause
