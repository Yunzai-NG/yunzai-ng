/**
 * 模块职责：应用生命周期 `create → start → stop`，装配全部内核子系统
 * 依赖方向：依赖内核各模块（config / logger / store / http / plugin / platform）；
 *          **不依赖任何插件**，这是本次重写的核心不变量，由 scripts/check-layering.mjs 守着
 * 生命周期：一个进程一个实例；`stop()` 是终态，重启请新建实例
 * 注意事项：装配顺序不是任意排列，以下七项是强制约束 ——
 *          1) 日志最先就绪，早于配置，否则「读配置时出错」无处记录。读到配置后就地更新输出策略
 *          2) 存储早于插件：插件加载失败要写状态、要记日志，两者都以 KV 为前提。存储只归内核，
 *             插件不能注册或替换驱动，见 store/index.ts
 *          3) 子系统接缝可后填 —— `hooks` 与 `subsystems` 是可变对象，装配完替换字段即可。
 *             `server.enable` 为 false 时刻意不建实例，让 `ctx.route()` 得到一条说明原因的错误，
 *             而不是一次静默不生效的注册
 *          4) `listen()` 排在插件加载之后、`app/ready` 之前：前者保证路由已齐，后者因为账号在
 *             `app/ready` 里开始连接，反向 WebSocket 的适配器要求端点已可接入
 *          5) AppView 全部用 getter —— 它被插件长期持有，值快照会让替换注册表后插件手里那份永远是空的
 *          6) 面板 API 在 `new App(...)` 之后挂载（要读 `app.status`）；方向仍单向，
 *             `server/api.ts` 收的是一组窄依赖加两个取值函数
 *          7) 内核不提供面板前端，只检测有没有插件提供 —— 留兜底会使「替换面板」退化成必须改内核
 */
import { readFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import type {
  AccountsView,
  AdapterRegistryView,
  AppView,
  BotApi,
  BotRegistryView,
  Disposer,
  LogLevel,
  Logger,
  PlatformInfo,
  PluginsView,
  ResourceUsage,
  RuntimePaths,
  ServerInfo
} from "@yunzai-ng/types"
import {
  CORE_CONFIG_NAME,
  applyLogLevel,
  coreConfigSchema,
  defineCoreConfig,
  loggerSettingsOf,
  serverSecurityWarning,
  type CoreConfigHandle,
  type CoreConfigSnapshot
} from "../config/core-config.js"
import { createConfigStore, type ConfigStore } from "../config/store.js"
import { createManagedServer, type ManagedServer } from "../server/index.js"
import { registerApi, API_SCOPE } from "../server/api.js"
import { createHttpClient, type ManagedHttpClient } from "../http/client.js"
import { createLoggerHub, type LoggerHub } from "../logger/index.js"
import { detectPlatform, sampleUsage } from "../platform/detect.js"
import { sampleSystem } from "../platform/system.js"
import { corePackageRoot, ensurePaths, resolvePaths } from "../platform/paths.js"
import { createEventBus, type CoreEventBus } from "../plugin/events.js"
import { unavailableHooks, type KernelHooks } from "../plugin/hooks.js"
import { PluginHost, createPluginsView, type LoadReport, type RegistryInspectors } from "../plugin/host.js"
import { PluginMarket } from "../plugin/market.js"
import { createServiceRegistry, type ServiceRegistry } from "../plugin/services.js"
import { watchScripts } from "../plugin/watch.js"
import { openKv, type KvStore } from "../store/index.js"
import { withTimeout } from "../util/defer.js"
import { parseDuration } from "../util/duration.js"
import { createMaintenanceView } from "./maintenance.js"
import { createPolicy, type KernelPolicy } from "./policy.js"
import { installRuntime, type RuntimeParts } from "./runtime.js"
import { createSqlSink, type ManagedSqlSink } from "./sql-sink.js"

/** 读不到 package.json 时用的版本号 */
const FALLBACK_VERSION = "0.0.0-unknown"

/** 日志文件名前缀 */
const LOG_BASENAME = "yunzai"

/** `app/stopping` 的默认等待上限毫秒 */
const DEFAULT_STOP_TIMEOUT = 5000

/** 这么短的间隔里再来的停机信号当作同一次按键的副本，不算「连按两次」 */
const DUPLICATE_SIGNAL_MS = 1000

/** 本进程里加载过的每一份内核的包根，跨份共享，见 `#warnDuplicateCore()` */
const CORE_COPIES: Set<string> = ((globalThis as Record<symbol, Set<string> | undefined>)[
  Symbol.for("yunzai-ng.core-copies")
] ??= new Set())
CORE_COPIES.add(corePackageRoot())

/**
 * 读内核版本
 * @returns 版本号；读不到时返回占位值而不是抛错 —— 版本号读不到不该让机器人起不来
 */
function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(corePackageRoot(), "package.json"), "utf8")) as { version?: unknown }
    return typeof pkg.version === "string" ? pkg.version : FALLBACK_VERSION
  } catch {
    return FALLBACK_VERSION
  }
}

/**
 * 把配置里可能是相对路径的目录解析成绝对路径
 * @param home 应用主目录
 * @param value 配置值
 * @returns 绝对路径；配置为空时 undefined
 */
function resolveUnder(home: string, value: string | undefined): string | undefined {
  if (!value) return undefined
  return isAbsolute(value) ? value : resolve(home, value)
}

/** 应用状态 */
export type AppStatus = "created" | "starting" | "running" | "stopping" | "stopped"

/** 创建应用的参数 */
export interface CreateAppOptions {
  /** 应用主目录；缺省按 `resolvePaths` 的优先级探测 */
  home?: string
  /** 可执行文件所在目录，用于探测便携模式标记文件 */
  runtime?: string
  /** 内核版本，缺省从 `@yunzai-ng/core` 的 package.json 读 */
  version?: string
  /**
   * 启动期日志级别
   *
   * 早于配置生效，供 CLI 的 `--debug` 使用 —— 排查"配置本身有问题"时，
   * 待配置加载完成后再设置级别已然过晚。
   */
  logLevel?: LogLevel
  /** 是否输出到控制台，缺省 true；跑在服务里可关掉只留文件 */
  console?: boolean
  /** 随发行版预置的插件目录（绝对路径） */
  builtinDirs?: string[]
  /** 额外插件目录，叠加在配置项 `plugins.dirs` 之上 */
  extraDirs?: string[]
  /** 是否监听配置文件的外部改动，缺省 true */
  watchConfig?: boolean
  /** `app/stopping` 的等待上限毫秒，缺省 5000 */
  stopTimeout?: number
}

/**
 * 可后填的子系统视图
 *
 * 这些注册表由阶段三（适配器 / 账号管理）提供，内核先置入空实现而非「未装配即抛错」：
 * `AppView` 是插件的高频读取对象，为一个尚未到达的阶段令插件失败并不适当。
 */
export interface KernelSubsystems {
  /** 适配器注册表 */
  adapters: AdapterRegistryView
  /** 在线 Bot 注册表 */
  bots: BotRegistryView
  /** 账号视图 */
  accounts: AccountsView
  /** 命令与定时任务清单（供 `AppView.plugins` 与 WebUI） */
  registries: RegistryInspectors
}

/**
 * 构造一组空的子系统视图
 * @returns 子系统视图
 */
function emptySubsystems(): KernelSubsystems {
  return {
    adapters: { list: () => [], get: () => undefined },
    bots: { get: () => undefined, bySelfId: () => undefined, online: () => [], size: 0 },
    accounts: { list: () => [], get: () => undefined },
    registries: { commands: () => [], tasks: () => [], middlewares: () => [] }
  }
}

/**
 * 从 Bot 注册表里挑一个账号
 *
 * 实现放在内核而非账号管理器：阶段三只需提供 `BotRegistryView` 这个纯查询接口，
 * 不必再实现一遍「省略 id 时取第一个」的约定。
 * @param bots Bot 注册表
 * @param id 账号记录 id 或平台 selfId；省略时取第一个在线账号
 * @returns Bot；无可用账号时 undefined
 */
function pickBot(bots: BotRegistryView, id?: string): BotApi | undefined {
  if (id === undefined || id === "") return bots.online()[0]
  return bots.get(id) ?? bots.bySelfId(id)
}

/** 装配好的内核部件（`createApp` 内部用） */
interface AppParts {
  /** 版本号 */
  version: string
  /** 目录布局 */
  paths: RuntimePaths
  /** 环境信息 */
  platform: PlatformInfo
  /** 日志枢纽 */
  loggerHub: LoggerHub
  /** 配置仓库 */
  configStore: ConfigStore
  /** 内核配置句柄 */
  config: CoreConfigHandle
  /** KV 存储 */
  kv: KvStore
  /** SQL 接缝 */
  sql: ManagedSqlSink
  /** HTTP 客户端 */
  http: ManagedHttpClient
  /** 服务注册表 */
  services: ServiceRegistry
  /** 事件总线 */
  events: CoreEventBus
  /** 策略 */
  policy: KernelPolicy
  /** 子系统接缝 */
  hooks: KernelHooks
  /** 插件宿主 */
  host: PluginHost
  /** 插件视图 */
  pluginsView: PluginsView
  /** 可后填的子系统视图 */
  subsystems: KernelSubsystems
  /** 运行期子系统 */
  runtime: RuntimeParts
  /**
   * 装配期已登记的回收动作
   *
   * `installRuntime` 早于 `new App(...)`，那时还没有 `own()`，故它把回收动作累积成
   * 数组由此处接手 —— 「从未 start() 的实例」也因此能被 `stop()` 完整回收。
   */
  disposers: Disposer[]
  /** 停机等待上限 */
  stopTimeout: number
  /** 共享服务器；`server.enable` 为 false 时是 undefined，见文件头第 3 条 */
  server: ManagedServer | undefined
  /** 插件市场，维护面要用它更新插件 */
  market: PluginMarket
}

/**
 * 应用实例
 *
 * 由 `createApp()` 创建。持有全部内核子系统，并负责按正确顺序把它们关掉 —— 没有这一层，
 * `Ctrl+C` 之后存储连接、浏览器进程与文件监听会各自漂着，要手动 kill。
 */
export class App {
  /** 内核版本 */
  readonly version: string
  /** 目录布局 */
  readonly paths: RuntimePaths
  /** 运行环境信息 */
  readonly platform: PlatformInfo
  /** 日志枢纽（WebUI 的日志回看与实时推送用它） */
  readonly loggerHub: LoggerHub
  /** 内核自己的日志器 */
  readonly logger: Logger
  /** 配置仓库（全部配置文件的登记处） */
  readonly configStore: ConfigStore
  /** 内核配置句柄 */
  readonly config: CoreConfigHandle
  /** KV 存储 */
  readonly kv: KvStore
  /** SQL 接缝 */
  readonly sql: ManagedSqlSink
  /** HTTP 客户端 */
  readonly http: ManagedHttpClient
  /** 服务注册表（`ctx.provide` / `ctx.inject`） */
  readonly services: ServiceRegistry
  /** 内核事件总线 */
  readonly events: CoreEventBus
  /** 策略（主人、前缀、维护模式） */
  readonly policy: KernelPolicy
  /** 子系统接缝；可变，装好后替换字段即可，已加载的插件立刻生效，见文件头第 3 条 */
  readonly hooks: KernelHooks
  /** 插件宿主 */
  readonly plugins: PluginHost
  /** 可后填的子系统视图；可变，同 `hooks` */
  readonly subsystems: KernelSubsystems
  /**
   * 运行期子系统的具体实现
   *
   * `subsystems` 是交给插件的只读窄视图，这里是完整实现 —— WebUI 要做的事（增删账号、
   * 驱动登录会话、读分发器积压）都在窄视图之外。插件拿不到它，只能经 `ctx.app` 用 `view`。
   */
  readonly runtime: RuntimeParts
  /** 只读应用视图（交给插件的那一份） */
  readonly view: AppView

  /** 插件视图 */
  readonly #pluginsView: PluginsView
  /** 共享服务器；`server.enable` 为 false 时没有 */
  readonly #server: ManagedServer | undefined
  /** 停机上限毫秒 */
  readonly #stopTimeout: number
  /** 需在 `stop()` 中回收的句柄；装配期与 `start()` 期登记的均在其中 */
  readonly #disposers: Disposer[]
  /** 当前状态 */
  #status: AppStatus = "created"
  /** 启动时间戳；未启动时为创建时间 */
  #startedAt = Date.now()
  /**
   * 重启处理器；无人接管时 undefined
   *
   * 与 `handleSignals()` 同一条判断：内核不该私自决定进程什么时候退出，故「停机之后
   * 做什么」由宿主注册（`yzng start` 注册成带约定退出码的 `process.exit`）。
   * 没有它时 `maintenance.requestRestart()` 只出声不停机 —— 停掉一个没有守护的实例
   * 等于把机器人关掉再也起不来。
   */
  #onRestart: (() => void | Promise<void>) | undefined
  /**
   * 关机处理器；无人接管时 undefined
   *
   * 与 `#onRestart` 完全对称，区别只在宿主给的退出码：那一个要让守护把进程拉起来，
   * 这一个要让守护认作「别重启」。内核不关心具体取值。
   */
  #onShutdown: (() => void | Promise<void>) | undefined

  /**
   * 内部构造函数，请用 `createApp()`
   *
   * 不标 `private` 是因为那样 `createApp()` 自己也调不了；封装靠 `AppParts` 不导出。
   * @param parts 已装配好的部件
   */
  constructor(parts: AppParts) {
    this.version = parts.version
    this.paths = parts.paths
    this.platform = parts.platform
    this.loggerHub = parts.loggerHub
    this.logger = parts.loggerHub.root.child({ scope: "kernel" })
    this.configStore = parts.configStore
    this.config = parts.config
    this.kv = parts.kv
    this.sql = parts.sql
    this.http = parts.http
    this.services = parts.services
    this.events = parts.events
    this.policy = parts.policy
    this.hooks = parts.hooks
    this.plugins = parts.host
    this.subsystems = parts.subsystems
    this.runtime = parts.runtime
    this.#pluginsView = parts.pluginsView
    this.#server = parts.server
    this.#stopTimeout = parts.stopTimeout
    // 复制而不是持有同一个数组：装配期那份数组不该在 App 建好之后还能被外部追加
    this.#disposers = [...parts.disposers]

    // 全部字段都是 getter：见文件头第 4 条
    const self = this
    this.view = {
      version: parts.version,
      paths: parts.paths,
      platform: parts.platform,
      policy: parts.policy,
      get startedAt(): number {
        return self.#startedAt
      },
      get adapters(): AdapterRegistryView {
        return self.subsystems.adapters
      },
      get bots(): BotRegistryView {
        return self.subsystems.bots
      },
      get accounts(): AccountsView {
        return self.subsystems.accounts
      },
      get plugins(): PluginsView {
        return self.#pluginsView
      },
      get server(): ServerInfo {
        // 单一来源：服务器信息只存在于接缝里，避免"改了监听端口但视图还是旧的"
        return self.hooks.server.info
      },
      /*
       * 维护面：`AppView` 上唯一能改变实例状态的一面
       *
       * 取普通字段而非 getter：它自身不随子系统替换而变（内部各方法都是现读），
       * 而 `canRestart` 那一项的「现读」由维护面自己经 `restartHandler` 完成。
       */
      maintenance: createMaintenanceView({
        market: parts.market,
        reload: name => parts.host.reload(name),
        logger: parts.loggerHub.root.child({ scope: "maintenance" }),
        stop: () => self.stop(),
        restartHandler: () => self.#onRestart,
        shutdownHandler: () => self.#onShutdown
      }),
      usage: (): ResourceUsage => sampleUsage()
    }
  }

  /** 当前状态 */
  get status(): AppStatus {
    return this.#status
  }

  /** 启动时间戳（毫秒） */
  get startedAt(): number {
    return this.#startedAt
  }

  /** 当前配置快照 */
  get settings(): CoreConfigSnapshot {
    return this.config.get()
  }

  /**
   * 启动：加载插件、开启配置热加载、广播 `app/ready`
   *
   * 插件加载失败不会导致启动失败：单个插件写错一个正则，不该让整个实例起不来。
   * 失败清单在返回值里，同时记一条 warn。
   * @returns 插件加载汇总
   * @throws 已经启动过或已停机时；此时应新建实例而不是重启
   */
  async start(): Promise<LoadReport> {
    if (this.#status !== "created") {
      throw new Error(
        `应用当前状态为 ${this.#status}，不能再次 start()。stop() 是终态（连接池与日志文件都已关闭），重启请新建实例`
      )
    }
    this.#status = "starting"
    this.#startedAt = Date.now()

    // 配置热加载：目录监听 + 变更回调。两者均登记进 #disposers，
    // 否则 stop() 之后 watcher 仍在运行，进程无法退出
    this.own(this.configStore.startWatching())
    this.own(
      this.config.onChange(change => {
        applyLogLevel(this.loggerHub, change.next)
        this.loggerHub.configureOutput(loggerSettingsOf(change.next))
        // emitDetached：配置回调可能来自 fs 事件，没人在等它的返回值；
        // 用 emit 会把插件监听器的耗时算进文件监听的回调里
        this.events.emitDetached("config/changed", CORE_CONFIG_NAME, change.paths)
      })
    )

    // 令牌要在安全警告之前落定：否则"未设置访问令牌"的警告会和紧随其后的
    // "已自动生成令牌"自相矛盾，用户不知道该信哪句
    if (this.#server) await this.#server.ensureToken()

    const warning = serverSecurityWarning(this.settings)
    if (warning) this.logger.warn(warning)

    // ctx.temp 只在正常卸载时回收；上次崩溃、强杀留下的文件已没有主人，插件加载前清掉
    await rm(join(this.paths.temp, "plugins"), { recursive: true, force: true }).catch((err: unknown) => {
      this.logger.warn(`清理上次遗留的插件临时文件失败：${err instanceof Error ? err.message : String(err)}`)
    })

    const report = await this.plugins.loadAll()
    if (report.failed.length > 0) {
      this.logger.warn(
        `${report.failed.length} 个插件未加载：${report.failed.map(f => f.name).join("、")}（详情见上文，或在面板的插件页查看）`
      )
    }
    this.logger.info(`插件就绪：成功 ${report.loaded.length} 个，失败 ${report.failed.length} 个，耗时 ${report.cost}ms`)
    this.#warnDuplicateCore()
    if (this.settings.plugins.watchScripts) {
      this.own(watchScripts({ root: this.paths.plugins, logger: this.logger, onChange: () => this.plugins.syncSingles() }))
    }

    // 监听要卡在这两步中间：
    // - 在 loadAll() 之后，插件的路由才齐，不会出现"面板半截可用"的窗口期；
    // - 在 app/ready 之前，因为账号是在那个事件里开始连接的（见 kernel/runtime.ts），
    //   而反向 WebSocket 的适配器需要端点已经能接入
    if (this.#server) {
      this.#reportPanel(this.#server)
      try {
        await this.#server.listen()
      } catch (err) {
        // 端口被占用不该让机器人整台起不来：消息收发和面板是两件独立的事
        this.logger.error(`共享服务器监听失败，面板与插件路由不可用：${err instanceof Error ? err.message : String(err)}`)
      }
    }

    await this.events.emit("app/ready")
    this.#status = "running"
    this.logger.info(`Yunzai NG ${this.version} 已启动`)
    // 启动后再预载 HTTP 实现：不拖慢启动，又免得首个请求（多半是用户的第一条命令）等它
    setImmediate(() => {
      this.http.warmup().catch((err: unknown) => this.logger.warn("HTTP 客户端预载失败，首个请求时再试", err))
    })
    return report
  }

  /**
   * 插件经另一条路径 import 到另一份内核时警告一次
   *
   * 两份内核互不认识：`instanceof` 判不出对方的错误类，模块级状态各存一份，启动还要多付一次加载。
   * 常见成因是链接目标与内核所在路径只差盘符大小写（`c:\` / `C:\`），或插件目录自带了一份内核。
   */
  #warnDuplicateCore(): void {
    if (CORE_COPIES.size < 2) return
    this.logger.warn(
      `进程里加载了 ${CORE_COPIES.size} 份内核，插件与内核拿到的不是同一份：${[...CORE_COPIES].join("、")}。` +
        "请让插件经主目录的 node_modules/@yunzai-ng 解析内核（重新执行 yzng start 会重建链接），" +
        "开发中的插件仓库重新执行 pnpm run link:framework"
    )
  }

  /**
   * 检测面板由谁提供，并在无人提供时给出可照做的一条指令
   *
   * 面板由插件调用 `ctx.panel()` 接管根路径，故检测必须排在 `plugins.loadAll()` 之后。
   * 无人提供不是错误，只记一条 info —— 不装面板插件是受支持的形态。
   * @param server 共享服务器
   */
  #reportPanel(server: ManagedServer): void {
    const claimant = server.claimant("/")
    if (claimant !== undefined) {
      this.logger.debug(`站点根路径由 ${claimant} 提供`)
      return
    }
    this.logger.info(
      `未检测到提供面板的插件，当前仅 ${API_SCOPE} 可用。可在插件市场安装 webui，或将其置入 ${this.paths.plugins}`
    )
  }

  /**
   * 停机：广播 `app/stopping`、卸载插件、按依赖倒序关闭内核资源
   *
   * 幂等，可重复调用。任何一步出错均只记日志并继续执行下一步 ——
   * 停机路径上"某个资源无法关闭"绝不能连带导致其后的资源全部泄漏。
   * @returns 全部关闭后兑现
   */
  async stop(): Promise<void> {
    if (this.#status === "stopping" || this.#status === "stopped") return
    this.#status = "stopping"
    this.logger.info("正在停机…")

    // 1) 先让插件保存状态。超时就不等了：一个插件卡在这里不能让整个进程停不下来
    try {
      await withTimeout(
        this.events.emit("app/stopping"),
        this.#stopTimeout,
        `插件处理 app/stopping 超过 ${this.#stopTimeout}ms，不再等待（可能有插件在停机回调里发网络请求）`
      )
    } catch (err) {
      this.logger.warn(err instanceof Error ? err.message : String(err))
    }

    // 2) 卸载插件：宿主会按逆加载顺序回收每个插件登记的资源
    await this.#safely("插件", async () => {
      const count = await this.plugins.dispose()
      this.logger.debug(`已卸载 ${count} 个插件`)
    })

    // 3) 关闭服务器。必须在插件卸载之后：插件的 Disposer 需摘除自身注册的路由，
    //    若先关闭服务器，那些 Disposer 面对的是一张已清空的表（幂等，但为无效执行），
    //    且停机过程中面板应当能响应至最后一刻
    if (this.#server) await this.#safely("共享服务器", () => this.#server?.close() ?? Promise.resolve())

    // 4) 装配期与 start() 期登记的回收动作，后进先出
    for (const dispose of this.#disposers.reverse()) {
      await this.#safely("运行期资源", dispose)
    }
    this.#disposers.length = 0

    // 5) 内核资源。顺序 = 依赖倒序：先断掉还会产生事件的，再关存储，最后关日志
    await this.#safely("事件总线", () => this.events.close())
    await this.#safely("SQL 连接", () => this.sql.closeAll())
    await this.#safely("KV 存储", () => this.kv.close())
    await this.#safely("HTTP 连接池", () => this.http.close())
    await this.#safely("配置监听", () => this.configStore.dispose())

    this.#status = "stopped"
    this.logger.info("已停机")
    // 日志放在最后：上面每一步都还要往里写
    this.loggerHub.flush()
    this.loggerHub.close()
  }

  /**
   * 接管 `SIGINT` / `SIGTERM`，收到信号时优雅停机后退出进程
   *
   * 刻意做成显式调用而不是 `createApp()` 里自动装上：嵌进别人程序里的内核不该
   * 私自决定进程什么时候退出。CLI 的 `yzng start` 调它，单元测试不调。
   * @returns 取消接管
   */
  handleSignals(): Disposer {
    /** 是否已经在停机 */
    let leaving = false
    /** 第一次信号的时刻 */
    let firstAt = 0

    /**
     * 信号处理
     * @param signal 信号名
     */
    const onSignal = (signal: NodeJS.Signals): void => {
      if (leaving) {
        // 紧跟着的那一个是同一次按键的副本：Unix 上 Ctrl+C 发给整个进程组，自带守护又转发一次。
        // 当成「连按两次」就是硬退出，KV / SQL 来不及关
        if (Date.now() - firstAt < DUPLICATE_SIGNAL_MS) return
        // 用户连按两次 Ctrl+C 的意思很明确：别等了。这时强退比"优雅"重要
        this.logger.warn(`再次收到 ${signal}，放弃优雅停机直接退出`)
        this.loggerHub.flush()
        process.exit(1)
      }
      leaving = true
      firstAt = Date.now()
      this.logger.info(`收到 ${signal}，开始停机（再按一次可强制退出）`)
      void this.stop().then(
        () => process.exit(0),
        () => process.exit(1)
      )
    }

    /**
     * 崩溃前把原因写进日志：fatal 会同步落盘，否则缓冲里最后那段连同崩溃原因一起丢掉。
     * 用 Monitor 而不是 uncaughtException：只记录，不吞掉崩溃
     * @param err 未捕获的异常
     */
    const onCrash = (err: Error): void => {
      this.logger.fatal("未捕获的异常，进程即将退出", err)
    }

    process.on("SIGINT", onSignal)
    process.on("SIGTERM", onSignal)
    process.on("SIGHUP", onSignal)
    process.on("uncaughtExceptionMonitor", onCrash)
    return () => {
      process.off("SIGINT", onSignal)
      process.off("SIGTERM", onSignal)
      process.off("SIGHUP", onSignal)
      process.off("uncaughtExceptionMonitor", onCrash)
    }
  }

  /**
   * 登记一个需在 `stop()` 中回收的句柄
   *
   * 回收按登记的逆序执行，位置是 `stop()` 的第 3 步：插件已卸载完毕，而存储、事件总线、
   * 日志仍开着。装配期（`new App` 之前）的回收动作走 `AppParts.disposers`。
   * @param dispose 回收函数
   */
  own(dispose: Disposer): void {
    this.#disposers.push(dispose)
  }

  /**
   * 接管「停机之后做什么」，使 `ctx.app.maintenance.requestRestart()` 真能生效
   *
   * 与 `handleSignals()` 同一条判断：**内核不该私自决定进程什么时候退出**，故这一步是
   * 显式的 —— `yzng start` 调它（退出后由 pm2 / systemd 一类的守护拉起），单元测试与
   * 嵌进别人程序里的内核不调。没有它时 `requestRestart()` 只记一条日志、不停机，
   * 因为停掉一个没有守护的实例等于把机器人关掉再也起不来。
   *
   * 处理器在停机**之后**调用，故它该做的就是退出进程本身。
   * @param handler 停机后执行的动作
   * @returns 撤回接管
   */
  onRestartRequest(handler: () => void | Promise<void>): Disposer {
    this.#onRestart = handler
    return () => {
      // 只撤自己那一个：后来者换掉处理器之后，先前那个句柄不该把它一起摘了
      if (this.#onRestart === handler) this.#onRestart = undefined
    }
  }

  /**
   * 接管「关机之后做什么」，使 `ctx.app.maintenance.requestShutdown()` 真能生效
   *
   * 与 `onRestartRequest()` 对称，区别只在处理器该给的退出码：重启要让守护把进程拉起来，
   * 关机要让守护认作「别重启」（`yzng start` 取 0）。内核不关心具体取值。
   * @param handler 停机后执行的动作
   * @returns 撤回接管
   */
  onShutdownRequest(handler: () => void | Promise<void>): Disposer {
    this.#onShutdown = handler
    return () => {
      if (this.#onShutdown === handler) this.#onShutdown = undefined
    }
  }

  /**
   * 执行一步关闭动作，失败只记日志
   * @param what 关闭对象的名字，用于日志
   * @param fn 关闭动作
   */
  async #safely(what: string, fn: () => unknown): Promise<void> {
    try {
      await fn()
    } catch (err) {
      this.logger.warn(`关闭${what}时出错，继续停机`, err)
    }
  }
}

/**
 * 创建应用
 *
 * 只装配，不启动：返回时子系统已就绪但没有账号在连、没有插件被加载。调用方可在此期间
 * 往 `hooks` / `subsystems` 里塞测试替身，再调 `start()`。
 * @param opts 参数
 * @returns 应用实例
 * @throws 目录创建失败、或全部 KV 驱动都打不开时
 */
export async function createApp(opts: CreateAppOptions = {}): Promise<App> {
  const version = opts.version ?? readVersion()
  const platform = detectPlatform()
  const paths = await ensurePaths(resolvePaths({ home: opts.home, runtime: opts.runtime }))

  // ── 1. 日志 ───────────────────────────────────────────────────────────
  // 轮转参数取 schema 默认值而不是另写一套魔数：默认值只有一个来源
  const logDefaults = coreConfigSchema.defaults().log
  const loggerHub = createLoggerHub({
    level: opts.logLevel ?? logDefaults.level,
    dir: paths.logs,
    basename: LOG_BASENAME,
    console: opts.console !== false,
    maxSize: logDefaults.maxSize * 1024 * 1024,
    keepDays: logDefaults.keepDays,
    maxFiles: logDefaults.maxFiles
  })
  const root = loggerHub.root
  const logger = root.child({ scope: "kernel" })
  logger.info(`Yunzai NG ${version} 装配中：${platform.os}/${platform.arch}，Node ${platform.nodeVersion}`)
  logger.debug(`主目录 ${paths.home}${platform.isTermux ? "（Termux）" : ""}${platform.lowMemory ? "，低内存模式" : ""}`)

  // ── 2. 配置 ───────────────────────────────────────────────────────────
  const configStore = createConfigStore({ dir: paths.config, logger: root, watch: opts.watchConfig !== false })
  const config = await defineCoreConfig(configStore)
  // 内核配置坏了就不起：沿用缺省值起来，存储目录、插件目录、端口都可能不是使用者的那份，
  // 看上去像数据全丢了；而这时任何一次保存（面板、生成令牌、addMaster）都会用缺省值覆盖整个文件
  if (config.broken !== undefined) {
    const lines = config.broken
      .filter(issue => issue.severity === "error")
      .map(issue => `  · ${issue.path === "" ? "(根)" : issue.path}：${issue.message}`)
    throw new Error(`${config.file} 有错，内核不启动（改好再启动；yzng doctor 会指出是哪一项）：\n${lines.join("\n")}`)
  }
  const settings = config.get()
  applyLogLevel(loggerHub, settings)

  loggerHub.configureOutput(loggerSettingsOf(settings))

  // ── 3. 存储 ───────────────────────────────────────────────────────────
  const kv = await openKv({
    dir: resolveUnder(paths.home, settings.store.dir) ?? join(paths.data, "store"),
    driver: settings.store.driver,
    logger: root
  })
  const sql = createSqlSink({ dir: join(paths.data, "sql"), logger: root, enabled: settings.store.sqlite })

  // ── 4. 网络 ───────────────────────────────────────────────────────────
  // 超时在这里就折算成毫秒：配置里是 "20s" 这类人写的形式，
  // 往下传字符串的话每一层都得再解析一次，也各有一次解析失败的机会
  const http = createHttpClient({
    logger: root,
    timeout: parseDuration(settings.net.timeout, 20_000),
    retry: settings.net.retry,
    proxy: settings.net.proxy,
    userAgent: settings.net.userAgent ?? `Yunzai-NG/${version}`
  })

  // ── 5. 注册表与事件 ───────────────────────────────────────────────────
  const services = createServiceRegistry()
  const events = createEventBus({ logger: root })
  const policy = createPolicy(config)

  // ── 6. 子系统接缝：能填的填真的，填不了的留 unavailable ────────────────
  const subsystems = emptySubsystems()
  const hooks = unavailableHooks()
  hooks.sql = sql
  hooks.bots = { pick: (id?: string) => pickBot(subsystems.bots, id) }

  // 共享服务器：关掉时刻意**不建实例**，`hooks.server` 保持 unavailable 占位。
  // 建一个"不监听的服务器"会让插件的 `ctx.route()` 注册成功却永远收不到请求，
  // 那比当场报错难查得多
  const server = settings.server.enable
    ? await createManagedServer({ config, logger: root.child({ scope: "server" }) })
    : undefined
  if (server) hooks.server = server

  // ── 7. 插件宿主 ───────────────────────────────────────────────────────
  // 插件目录：配置里的相对路径按主目录解析，命令行传的追加在后面
  const extraDirs = [
    ...settings.plugins.dirs.map(dir => resolveUnder(paths.home, dir)).filter((dir): dir is string => dir !== undefined),
    ...(opts.extraDirs ?? [])
  ]

  /**
   * 装配期的自引用槽
   *
   * 宿主要 `AppView`，而 `AppView.plugins` 正是宿主提供的 —— 死结只能靠
   * "先建宿主、事后回填"解开。用对象槽而不是 `let`，是为了让"这里有意存在
   * 一个装配期的空窗"这件事在类型上就写明白（`app?: App`）。
   */
  const selfRef: { app?: App } = {}

  const host = new PluginHost({
    paths,
    logger: root,
    config: configStore,
    kv,
    http,
    services,
    events,
    hooks,
    app: () => {
      if (!selfRef.app) throw new Error("内部错误：应用尚未装配完成就有人取用 AppView")
      return selfRef.app.view
    },
    extraDirs,
    builtinDirs: opts.builtinDirs,
    // 注意：禁用清单在这里固定下来。面板上"禁用某插件"应当同时 patch 配置
    // 并调用 host.unload()，这样无需重启也能立刻生效
    disabled: settings.plugins.disabled,
    setupTimeout: parseDuration(settings.plugins.loadTimeout, 30_000)
  })

  const pluginsView = createPluginsView(host, {
    commands: () => subsystems.registries.commands(),
    tasks: () => subsystems.registries.tasks(),
    middlewares: () => subsystems.registries.middlewares()
  })

  // 插件市场：只负责取索引与读写插件目录，不参与加载。安装完成后由面板决定
  // 何时调用 host.loadAll()，因此它与宿主之间没有直接依赖
  const market = new PluginMarket({
    http,
    logger: root.child({ scope: "market" }),
    pluginsDir: paths.plugins,
    tempDir: join(paths.temp, "market"),
    cacheFile: join(paths.cache, "market-index.json"),
    // 自登记落在 data 而非 cache：清缓存是使用者随手会做的事，而登记一旦丢了，那几个
    // 自定义插件就再也更新不了（`entry()` 找不到条目）—— 那种损坏与清缓存的动作隔着几天
    customFile: join(paths.data, "market-custom.json"),
    coreVersion: version,
    settings: () => {
      const current = config.get().market
      return {
        sources: current.sources,
        mirror: current.mirror,
        cacheTtl: parseDuration(current.cacheTtl, 3_600_000),
        timeout: parseDuration(current.timeout, 15_000)
      }
    }
  })

  // ── 8. 运行期子系统 ───────────────────────────────────────────────────
  // 必须在 new App 之前：否则 AppView 会存在一段"子系统仍为空占位"的窗口期，
  // 见 kernel/runtime.ts 文件头第 2 条。回收动作先行累积，交由 App 接手
  const disposers: Disposer[] = []
  const runtime = installRuntime({
    logger: root,
    config,
    kv,
    events,
    policy,
    hooks,
    subsystems,
    plugins: name => host.runtime(name),
    groupRules: name => host.acceptsGroupRules(name),
    own: dispose => void disposers.push(dispose)
  })

  const app = new App({
    version,
    paths,
    platform,
    loggerHub,
    configStore,
    config,
    kv,
    sql,
    http,
    services,
    events,
    policy,
    hooks,
    host,
    pluginsView,
    subsystems,
    runtime,
    disposers,
    server,
    market,
    stopTimeout: opts.stopTimeout ?? DEFAULT_STOP_TIMEOUT
  })
  selfRef.app = app

  // ── 9. 面板 ───────────────────────────────────────────────────────────
  // 必须在 new App 之后：API 要读 `app.status` 与 `app.startedAt`，而这两个只有
  // 实例才有。反过来 api.ts 不认识 App —— 它收的是一组窄依赖与两个取值函数，
  // 于是 app → api 是单向的（见 server/api.ts 文件头第 1 条）
  if (server) {
    app.own(
      registerApi(server, {
        version,
        paths,
        platform,
        logger: root.child({ scope: "api" }),
        config,
        configStore,
        loggerHub,
        plugins: host,
        market,
        registries: {
          commands: () => subsystems.registries.commands(),
          tasks: () => subsystems.registries.tasks(),
          middlewares: () => subsystems.registries.middlewares()
        },
        adapters: runtime.adapters,
        adapterOwner: id => runtime.adapters.entry(id)?.owner,
        accounts: runtime.accounts,
        logins: runtime.logins,
        bots: runtime.bots,
        renderers: runtime.renderers,
        dispatcher: runtime.dispatcher,
        server,
        storage: { kv: kv.inspector, sql },
        status: () => app.status,
        startedAt: () => app.startedAt,
        usage: () => sampleUsage(),
        system: () => sampleSystem()
      })
    )
  }

  return app
}
