#!/bin/bash
# setup_db.sh - X402 Database Setup Script for Unix/macOS/Git Bash

echo "=========================================="
echo "      X402 資料庫設定與初始化腳本"
echo "=========================================="
echo ""

# 1. 進入 Backend 資料夾
if [ -d "Backend" ]; then
    cd Backend
fi

# 2. 確認或建立 .env 檔案
if [ ! -f ".env" ]; then
    echo "[INFO] 找不到 .env 檔案，正在從 .env.example 複製..."
    cp .env.example .env
    echo "[WARN] 請開啟 .env 檔案，並修改其中的 DATABASE_URL 設定。"
    echo "       預設值: postgresql://postgres:postgres@localhost:5432/x402_db?schema=public"
    echo ""
    read -n 1 -s -r -p "請在修改完成後，按任意鍵繼續..."
    echo ""
else
    echo "[INFO] 已檢測到 .env 檔案。"
    echo "[WARN] 請確保其中的 DATABASE_URL 已正確設定。"
    read -p "是否需要現在修改 .env 檔案？(y/n): " choice
    if [[ "$choice" =~ ^[Yy]$ ]]; then
        if [ -n "$EDITOR" ]; then
            $EDITOR .env
        elif command -v nano &> /dev/null; then
            nano .env
        elif command -v vim &> /dev/null; then
            vim .env
        else
            echo "請手動編輯 .env 檔案，編輯完成後在此視窗按任意鍵繼續..."
            read -n 1 -s -r
        fi
    fi
fi

echo ""
echo "=========================================="
echo "步驟 2/4: 建立資料庫與執行 Migration"
echo "=========================================="
npm run db:migrate
if [ $? -ne 0 ]; then
    echo "[ERROR] Migration 執行失敗！請檢查資料庫連線與狀態。"
    exit 1
fi

echo ""
echo "=========================================="
echo "步驟 3/4: 播種 (Seed) 測試資料"
echo "=========================================="
npm run db:seed
if [ $? -ne 0 ]; then
    echo "[ERROR] Seed 執行失敗！"
    exit 1
fi

echo ""
echo "=========================================="
echo "步驟 4/4: 開啟視覺化管理介面 (Prisma Studio)"
echo "=========================================="
echo "正在開啟 Prisma Studio 網頁介面..."
echo "(提示: 請在結束使用後，按下 Ctrl+C 結束 Prisma Studio)"
npm run db:studio
