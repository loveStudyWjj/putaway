# 构建与测试

## 命令

```bash
npm run dev     # vite 开发（web/PWA 形态，Capacitor.isNativePlatform()=false 走 web 兜底）
npm test        # vitest run：db.test.ts + db.stress.test.ts
npm run build   # tsc --noEmit && vite build → dist/
npm run apk     # build + cap sync + gradlew assembleDebug（等效于下面的 bat）
build-apk.bat   # Windows 一键：build → cap sync android → assembleDebug → 拷贝 wugui.apk
npm run icons   # scripts/make-icons.mjs 重生成应用图标
```

## 环境要求

- **JDK 21**（AGP 需要 Java 17+；本机 jdk-11 会报 `Android Gradle plugin requires Java 17`）
- Android SDK platform 35
- 路径解析顺序：`.env` 里的 `JAVA_HOME` / `ANDROID_HOME`（/ `ANDROID_SDK_ROOT`）**优先于**系统环境变量——`build-apk.bat` 已改为 `.env` 优先，专门防系统 JAVA_HOME 指向旧 JDK
- `.env`、`.env.*`（除 `.env.example`）、`*.apk`、`*.keystore`、`keystore.properties` 均在 gitignore —— 密钥和构建产物不入库

## 打包产物

```
android/app/build/outputs/apk/debug/app-debug.apk  →  项目根 wugui.apk（bat 自动拷贝）
```

debug 包签名一致可覆盖安装；**让用户覆盖装、别先卸载**——卸载会连 IndexedDB + SharedPreferences 一起清。

## 版本号三处同步（每次打包必做）

**规约：每次重新打 APK 都必须递增版本**——功能更新走 minor，修复走 patch；`versionCode` 只增不减（Android 靠它判断升级）。

| 位置 | 字段 |
|---|---|
| `android/app/build.gradle` | `versionCode`（必须递增）/ `versionName` |
| `package.json` | `version` |
| `src/locales/zh.ts` + `en.ts` | `settings.footer`（设置页页脚显示） |

当前：**v1.5 / versionCode 6**。

`android/capacitor-cordova-android-plugins/build.gradle` 里的 versionCode/Name 是插件库自身版本，**不动**。

## 测试要点

- `npm test` 跑真实 Dexie（fake-indexeddb），schema 迁移路径会真实执行——改 `version(n)` 后测试必须过
- `db.stress.test.ts` 输出耗时基线（聚合/搜索/排序），回归时可比对
- 无 lint/CI；提交前手动跑 `npx tsc --noEmit && npm test`

## 常见构建坑

| 症状 | 原因 |
|---|---|
| `Android Gradle plugin requires Java 17` | JAVA_HOME 指向 jdk-11 → 检查 .env 是否被系统变量干扰（已修：.env 优先） |
| WebView 里 `fetch` 跨域 | 不该出现——`CapacitorHttp: enabled` 已把 fetch 代理到原生；别引入 axios/XHR |
| 相机/相册无响应 | Manifest 权限缺失或被拒；相册多选 `pickImages` 在 Android <13 忽略 `limit`（已不依赖） |
| bat 输出中文乱码 | 控制台代码页问题，无害（构建本身正常） |
