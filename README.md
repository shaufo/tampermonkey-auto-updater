# Tampermonkey 更新助手

一个 Chrome / Edge（Chromium，Windows）扩展：在专门的最小化后台窗口中定期检查 Tampermonkey 中已安装脚本的更新；Tampermonkey 直接静默安装，或者弹出更新确认页时自动点击“更新”/“Update”（被手动修改的脚本在关闭保护后点击“Overwrite”）。

> 脚本的下载、校验和安装全部由 Tampermonkey 自己完成。本扩展只负责触发 Tampermonkey 自带的“触发一次更新”操作、读取脚本列表中的名称和版本，并在确认页点击更新按钮。不会读取或上传脚本源码，也不会访问任何外部服务器。

![Tampermonkey 更新助手面板](docs/popup.png)

## 系统要求

- Windows 10 / 11。
- Chrome 或 Edge，版本 ≥ 120（`manifest.json` 中 `minimum_chrome_version` 为 120）。
- 已安装并启用 **Tampermonkey（篡改猴）**，在 5.5.1 上完成测试。
- Tampermonkey 设置中的 **“自动安装”**（`scriptUpdateAutomaticInstall`）需要开启。如果关闭，Tampermonkey 只会弹出通知而不会打开更新确认页，本扩展无法自动点击通知。
- 安装辅助程序需要 Windows 自带的 PowerShell 与 .NET Framework 4.x（`csc.exe`），不需要管理员权限。

## 下载与安装

- 仓库地址：<https://github.com/shaufo/tampermonkey-auto-updater>
- 从 GitHub Releases 下载最新版：[最新 Release](https://github.com/shaufo/tampermonkey-auto-updater/releases/latest)

请先把整个 `tampermonkey-auto-updater` 文件夹放到一个**之后不会移动**的位置（辅助程序清单中记录的是绝对路径）。

1. **注册本地辅助程序**（每个 Windows 用户执行一次）。在本目录打开 PowerShell，运行：

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\native\install.ps1
   ```

   脚本会：
   - 如缺少 `native\TampermonkeyUpdateHelper.exe`，先用系统自带的 `csc.exe` 编译；
   - 生成 `%LOCALAPPDATA%\TampermonkeyUpdateHelper\com.tampermonkey.update_helper.json`；
   - 为当前用户注册 Chrome 与 Edge 的 Native Messaging Host（`HKCU\Software\Google\Chrome\NativeMessagingHosts\...` 和 `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\...`），无需管理员权限。

2. **加载扩展**：
   - 打开 `chrome://extensions`（Edge 为 `edge://extensions`），开启右上角 **开发者模式**。
   - 点击 **加载已解压的扩展程序**，选择本目录（包含 `manifest.json` 的文件夹）。不要直接选择 zip；如果拿到压缩包，请先解压。
   - 本扩展在 `manifest.json` 中固定了公钥，因此加载后的扩展 ID 始终为 `ojnacnocjjmeemgplombajppolkkhmei`，与辅助程序允许的来源一致。

3. 建议把“Tampermonkey 更新助手”固定到工具栏。点击图标打开面板，即可看到状态或立即检查。

> 如果之后移动了本文件夹，请重新运行 `native\install.ps1`。更新扩展代码后，在扩展管理页点击本扩展的“重新加载”，再重新打开面板。

## 使用

点击工具栏图标打开面板：

- **自动检查更新**：默认开启。按下方“检查频率”在后台定时检查（浏览器运行期间生效），标题下方会显示下一次计划检查时间。
- **检查频率**：每 15 分钟 / 每 30 分钟 / 每 1 小时 / 每 3 小时 / 每 6 小时 / 每 12 小时 / 每天，与之前一致；新增 **每天固定时间**：选中后可自由选择每天的一个时刻（24 小时制时:分，默认 08:00），到点自动检查。若到点时浏览器没有打开，会在之后首次启动浏览器时补跑一次，再按每天的设定时间排期。
- **保护手动修改的脚本**：默认开启。在 Tampermonkey 中编辑过（带有本地修改标记）的脚本，更新时会停在“Overwrite / 覆盖”提示页，扩展**不会点击**，并在结果中记为“已跳过”；该提示页会保留，由用户自行决定覆盖还是取消。关闭此开关后，扩展才会点击“Overwrite”。
- **立即检查更新**：立即扫描全部已安装脚本；检查过程中按钮变为 **停止检查**。
- **打开 Tampermonkey 面板**：打开 Tampermonkey 的“已安装脚本”页面。
- **上次检查**：显示已更新、已是最新、已跳过、失败的数量，以及版本变化、跳过原因或失败原因。

### 检查时的行为

1. 扩展确认 Tampermonkey 已安装并启用，记录当前前台应用/窗口（可以不是 Chrome），然后创建一个**最小化**的专用 Chrome 后台窗口并打开 Tampermonkey 的 `已安装脚本` 页面（创建时不会在屏幕上闪现）。
2. 为了让 Windows UI Automation 能读取页面控件，扩展会让这个专用窗口短暂获得一次焦点、立即刷新管理页，页面加载完成后**马上最小化**并交还前台（通常 0.3～0.8 秒）；之后整个检查都只操作这个最小化窗口，不再切换用户的可见标签页。
3. 本地辅助程序在最小化窗口中逐行调用每个脚本的“检查更新”入口（与点击该行“最后更新”时间旁的小图标等效），Tampermonkey 自己检查每个脚本的更新地址：
   - 如果 Tampermonkey 设为静默安装且脚本没有需要确认的警告，它会直接安装新版本；
   - 如果 Tampermonkey 打开 `ask.html` 更新确认页，它通常会开在当前用户窗口的**活动标签**；扩展在它出现的一瞬间就把标签切回你原来所在的页面（确认页在后台继续加载，不会替换你正在看的网页），加载完成后立即把它移到最小化后台窗口。辅助程序随后在最小化窗口中逐个激活确认页并处理。
4. 辅助程序会核对最小化后台窗口里的页面，再验证并点击：
   - 普通更新提示：同时存在“更新/Update”按钮和“禁用更新/Disable Updates”按钮；
   - 被手动修改脚本的提示：存在“Overwrite / 覆盖”按钮以及本地修改警告文字；
   - 验证通过后，才点击对应的确认按钮。其他安装、删除或修改确认页不会被点击。
5. 每次点击前后，辅助程序都会立即把系统前台窗口还给原来的应用。确认结束后，扩展会再短暂把后台窗口恢复焦点、刷新以读取最新版本，然后再次最小化并归还焦点。
6. 检查结束后重新读取脚本版本，对比前后差异，将结果写入“上次检查”，并关闭本次创建的专用窗口（用户原来打开的管理页不会被改动）。原本的前台应用会在结束时再次被恢复；如果检查前 Chrome 的主窗口是最小化的，结束时也会重新最小化，不会把它留在桌面上。

因“保护手动修改的脚本”而保留的确认页（以及确认失败后仍停留的更新确认页）会被移回原来的 Chrome 窗口并保持为**非活动标签**，同时被扩展记住。之后关闭保护并再次点击“立即检查更新”，扩展会继续处理这些已保留的确认页，无需先手动关闭它们；如果同一次更新又生成了新的确认页，扩展会确认新提示，并悄悄关闭已经失效的旧提示页。

### 结果含义

- **已更新**：检查后版本与检查前不同（无论是 Tampermonkey 静默安装还是自动确认了提示）。
- **已是最新**：版本未变化，且没有触发保护或失败。
- **已跳过**：检测到脚本被手动修改，且开启了“保护手动修改的脚本”；对应的确认页会保留。
- **失败**：辅助程序不可用、页面结构不符合预期、确认按钮点击失败等；详情见面板中的原因。

## 注意事项与已知限制

- **仅支持 Windows + Chrome/Edge**：扩展依赖本地的 Windows UI Automation 辅助程序来操作另一个扩展的界面。
- **后台模式不是“零焦点占用”**：Windows UI Automation 要求页面至少真实渲染过一次，所以每次检查开始和结束时需要短暂把专用窗口切到前台预热一次，然后立即最小化并归还原来应用的前台；预热时长已尽量压缩（只到管理页加载完成，通常 0.3～0.8 秒）。确认期间 UI Automation 点击仍可能带来几十毫秒级的焦点切换，辅助程序每次都会立刻恢复原窗口，若前台没有变化则不做多余操作。检查过程中最好仍避免密集键鼠操作。
- **更新确认页不会替换你正在看的网页**：Tampermonkey 会把确认页开在 Chrome 的“最近活动窗口”中的活动标签上，扩展会在它出现的一瞬间把标签切回原页面（可能看到标签栏极短地闪一下），确认页在后台加载完成后被移入最小化窗口处理。若某个确认页在后台始终无法被读取，才会短暂把专用窗口预热一次（通常 1 秒内）后重试。
- **被保护而保留的确认页请不要直接关闭**：直接关闭后，Tampermonkey 可能暂时记住已发现的更新，再次检查可能不会立即重新弹出提示。此时可等待其缓存过期，或在 Tampermonkey 中手动处理该脚本。
- **仅适配 Tampermonkey**（在 5.5.1 上测试），不支持 Violentmonkey、ScriptCat 等。Tampermonkey 未来版本若改动页面结构或按钮文字，可能需要更新辅助程序。
- **Tampermonkey 需开启“自动安装”**：关闭时只会出现浏览器通知，本扩展不会点击系统/浏览器通知，因此无法自动应用更新。
- 在 Tampermonkey 中关闭了“检查更新”的脚本不会被更新，检查结果可能显示为“已是最新”。
- 被禁用的脚本仍会被触发检查（Tampermonkey 的“触发一次更新”对它们也生效）。
- 如果同时安装了 Tampermonkey 正式版和 Beta 版，扩展会优先使用正式版；找不到正式版时使用第一个可用的 Tampermonkey。
- 更新地址失效、网络异常或确认页被其他程序占用时，对应脚本会进入“失败”，不影响其他脚本。
- 浏览器关闭时无法检查；重新打开浏览器后会恢复计划任务，并在到期时检查。

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `alarms` | 定时触发自动检查。 |
| `management` | 检测 Tampermonkey 是否安装、启用，并读取其版本。 |
| `nativeMessaging` | 与本机 Windows 辅助程序通信（仅本机）。 |
| `storage` | 保存设置、进行中的检查状态和最近一次检查报告（仅本地）。 |
| `tabs` | 创建/刷新专用后台窗口、移动并激活确认页、把用户窗口切回原标签。 |

本扩展没有 `debugger`、`scripting`、`host_permissions` 或任何网站访问权限。

## 工作原理

```
扩展 Service Worker
  ├─ 定时/手动触发 → 记录前台应用 → 创建专用 Chrome 窗口 → 预热后最小化
  ├─ Native Messaging → TampermonkeyUpdateHelper.exe（C# / UI Automation）
  │     ├─ get_foreground / restore_foreground：记录并恢复用户原来的窗口
  │     ├─ check_all：定位最小化后台窗口 → 逐行触发脚本更新检查
  │     ├─ confirm_ask：在最小化后台窗口的确认页点击 更新/Update/Overwrite（受保护时跳过）
  │     └─ read_versions：读取最小化后台窗口中的脚本名称与版本
  └─ 监听新 ask.html 标签 → 加载完成后移入最小化窗口 → confirm_ask → 前后版本对比
```

- 扩展通过 `chrome.management` 找到 Tampermonkey 扩展 ID，并打开它的 `options.html#nav=installed`。
- 辅助程序通过 Chrome 父进程 PID 找到同一个 Chrome 实例创建的最小化窗口，并用地址栏/页面结构确认它是 Tampermonkey 的已安装脚本页或更新确认页；它不再要求用户的前台窗口必须是 Chrome。每次 UI Automation 操作前后会记录/恢复前台 HWND；必要时使用 Alt 轻触解除 Windows 的前台锁定。
- 最小化窗口的页面控件树只在窗口至少真实聚焦渲染过一次后才对 UI Automation 可见，因此后台窗口采用“一次预热 → 最小化 → 单次刷新 → 再次预热读取”的流程。
- 所有更新安装都由 Tampermonkey 完成；扩展与辅助程序不直接下载脚本、不修改 Tampermonkey 存储、不注入脚本。

## 故障排查

- **面板提示“未找到本地辅助程序”/“Native host has exited”**：重新运行 `native\install.ps1`，然后重启浏览器；确认本文件夹没有移动。可在 `chrome://extensions` 查看扩展 ID 是否为 `ojnacnocjjmeemgplombajppolkkhmei`。
- **查看辅助程序日志**：`%LOCALAPPDATA%\TampermonkeyUpdateHelper\helper.log`。日志只记录请求类型、页面验证结果、按钮名称和错误，不记录脚本源码。
- **更新没有发生**：确认 Tampermonkey 设置中“自动安装”已开启；确认脚本本身的“检查更新”没有关闭；确认脚本有可用的 `@updateURL`/`@downloadURL`。
- **手动修改过的脚本一直显示“已跳过”**：这是默认保护。确认要覆盖时，在面板关闭“保护手动修改的脚本”后再检查，或直接在保留的 Tampermonkey 确认页中自行点击。
- **卸载辅助程序**：运行 `powershell -ExecutionPolicy Bypass -File .\native\uninstall.ps1`，它会移除 Chrome/Edge 注册项与本地清单；随后在扩展管理页移除本扩展。

## 文件结构

- `manifest.json`：MV3 配置（固定扩展公钥、权限、图标）。
- `background.js`：Service Worker、定时任务、Native Messaging 调用、确认页监听、版本对比与报告。
- `popup.html` / `popup.css` / `popup.js`：中文管理面板。
- `icons/`：16 / 32 / 48 / 128 图标。
- `native/Program.cs`：Windows UI Automation 辅助程序源码（C#）。
- `native/build.ps1`：用系统自带 .NET Framework 编译器构建辅助程序。
- `native/install.ps1` / `native/uninstall.ps1`：当前用户级的 Chrome/Edge Native Messaging Host 注册与卸载。
- `native/TampermonkeyUpdateHelper.exe`：已编译的辅助程序。
- `docs/popup.png`：管理面板截图。

## 许可证

[MIT](LICENSE)
