# Vibe Usage Desktop

[English](README.md) | 繁體中文

Vibe Usage Desktop 是 vibe-usage 生態的跨平台桌面版（macOS / Windows / Linux）：
內嵌 [vibe-usage-local-server](https://github.com/jwcrystal/vibe-usage-local-server)，
並打包我們維護、負責收集用量的
[vibe-usage CLI fork](https://github.com/jwcrystal/vibe-usage)，再加上系統匣／
選單列讀數與 dashboard 視窗。

- 系統匣圖示 + 選單：開啟 dashboard、登入自啟、結束；macOS 選單列以雙行顯示
  dashboard 所選區間的費用與 Token 總計（其他平台：同樣數字顯示在 tooltip）
- 內嵌伺服器跑在 `http://127.0.0.1:3456`（同一資料檔
  `~/.vibe-usage-server/data.json`、同一張價格表）
- 關閉視窗後應用留在系統匣；macOS 的 Dock 圖示也會一起消失，重新打開 dashboard
  才回來。要結束請由匣選單
- 若 port 3456 已被占用（例如 launchd agent），應用會直接連上執行中的伺服器——不衝突、共用資料
- 版號顯示在 dashboard 標題列、選單列彈出面板與 About（桌面、內嵌 CLI、Electron）；
  `vibe-usage --version` 印出內嵌 CLI 自己的版號

## 平台差異

- 訂閱配額在三平台都會抓取；列出配額的地方是 dashboard。彈出面板與選單列數字
  僅限 macOS——Windows 與 Linux 的系統匣提供選單（含四個 Quota Sync 開關）
  與 dashboard 卡片。
- 只有 Codex、CommandCode、Claude Code、OpenCode Go 會把配額快照上傳到
  dashboard。Kimi、Z.ai（ZCode）、Grok 由 `cli/` 在本機讀取、不上傳；
  Cursor 只做偵測，沒有配額來源。
- 背景同步需要服務管理器：launchd（macOS）、systemd（Linux）、
  Task Scheduler（Windows）。沒有 systemd 的 Linux 主機，`daemon install`
  會回報平台不支援；dashboard 的「更新」按鈕仍可執行一次性同步，一併刷新
  你已開啟的配額。
- 配額卡片的登入按鈕會用終端機執行產品自己的 CLI：macOS 用 Terminal.app、
  Windows 開 `cmd` 視窗、Linux 依序找第一個可用的終端機模擬器。都開不起來時
  改開產品官網。

## 截圖

### macOS 選單列

<p align="center">
  <img src="docs/screenshots/menu-bar.png" width="360" alt="macOS 選單列彈出面板，顯示費用、Token 總計、模型成本、趨勢與訂閱配額">
</p>

### 展開 Dashboard

![展開的 Dashboard，顯示每小時趨勢、分時活躍熱力圖、用量分布與詳細紀錄](docs/screenshots/dashboard.png)

## 本專案與 vendored 部分

- **本專案擁有：** Electron 外殼——系統匣／選單列讀數、彈出面板、登入啟動器、
  打包與 About 視窗。
- **Vendored：** `server/`（來自 vibe-usage-local-server）與 `cli/`
  （我們從 vibe-cafe/vibe-usage fork 出來）。兩者都是已提交的快照，不在本
  repo 內修改。
- **共用、不重複：** 資料檔 `~/.vibe-usage-server/data.json`、`~/.vibe-usage`
  下的 CLI 設定，以及價格表。

## 安裝

```bash
npm install
npm start
```

`server/` 與 `cli/` 是已提交的 vendor 快照——不需要任何 sibling checkout 即可建置與執行。要刷新快照，先把來源 repo 複製到本專案隔壁，再重新同步：

```bash
git clone https://github.com/jwcrystal/vibe-usage-local-server ../vibe-usage-local-server
git clone https://github.com/jwcrystal/vibe-usage ../vibe-usage   # vibe-cafe/vibe-usage 的 fork
npm run sync-server   # vendor ../vibe-usage-local-server/src -> ./server
npm run preflight     # vendor ../vibe-usage @HEAD -> ./cli
```

## Smoke test

```bash
npm run smoke         # 啟動內嵌伺服器，GET /，以 0/1 結束
npm test              # node:test 單元測試（終端機登入啟動、路徑規則）
```

## 建置安裝檔

```bash
npm run dist:mac      # dist/ Vibe Usage Desktop.dmg（未簽署）
npm run dist:win      # dist/ NSIS installer
npm run dist:linux    # dist/ AppImage
npm run dist          # 三平台全部（可從任何主機跨建）
```

## Icon

`icon-source.svg` 改編自
[vibe-usage-app](https://github.com/vibe-cafe/vibe-usage-app) 的 pixel-art mark
（改色為靛藍底白圖；上游為 MIT）。重新產生：

```bash
magick -background none icon-source.svg -resize 1024x1024 build/icon.png
```

## 致謝

- [`cli/`](cli/) — vendored 自我們的 fork [jwcrystal/vibe-usage](https://github.com/jwcrystal/vibe-usage)（MIT，基於 [vibe-cafe/vibe-usage](https://github.com/vibe-cafe/vibe-usage)），由 `scripts/sync-cli.sh` 重新同步
- [`server/`](server/) — vendored 自 [vibe-usage-local-server](https://github.com/jwcrystal/vibe-usage-local-server)
- 應用圖示改編自 [vibe-usage-app](https://github.com/vibe-cafe/vibe-usage-app)（MIT）

## License

MIT — 見 [LICENSE](LICENSE)。`cli/` 內含 vendored 上游程式碼（MIT），
詳見 [cli/NOTICE](cli/NOTICE)。
