/**
 * 模块职责：运行期子系统装配的端到端测试 —— 阶段三的验收用例
 * 依赖方向：测试文件，依赖 kernel/app、kernel/runtime、testing/mock-adapter
 * 生命周期：每个用例一套临时主目录 + 一个应用实例，afterEach 停机并删目录
 * 注意事项：这组用例走的是**完整真实链路**：真实的 `createApp()`、真实地从磁盘 import
 *          一个插件、真实地经 `ctx.registerAdapter()` 注册适配器、真实地建立账号连接、
 *          事件真实地自 `host.submit()` 进入管线。其间任何一处装配错误
 *          （前缀策略未注入路由、prompts 只提供给工厂而未提供给分发器、账号上线时机
 *          挂错事件）都会在此处显现 —— 这正是 kernel/runtime.ts 存在的理由，
 *          其十余条装配若以单测逐个 mock，反而测不出"装配至错误的对象"。
 *
 *          夹具插件从 `globalThis` 取 Mock 适配器：临时目录中没有 node_modules，
 *          其无法 import 到 `@yunzai-ng/core`。与 plugin/host.test.ts 的做法一致。
 *
 *          断言一律等待 `mock.waitForSend()`，不应写 `await mock.driver.receive*()` ——
 *          投递是单向的，见 testing/mock-adapter.ts 文件头第 2 条。
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { AdapterProvider, CommandDoneInfo, MessageSentInfo } from "@yunzai-ng/types"
import { createMockAdapter, type MockAdapter, type MockAdapterOptions } from "../testing/mock-adapter.js"
import { createApp, type App } from "./app.js"

/** 夹具插件名，也是它的目录名 */
const PLUGIN = "mock-adapter"

/** 夹具与测试之间的共享通道 */
interface TestGlobals {
  /** 注入给夹具的 Mock 适配器提供方 */
  __yzngMock?: AdapterProvider
}

/** 取共享全局 */
const shared = (): TestGlobals => globalThis as unknown as TestGlobals

/**
 * 夹具插件源码
 *
 * 注册适配器 + 五条命令 + 一个改写型中间件，覆盖 `installRuntime` 里几乎每根线。
 * 用字符串拼接而不是模板字符串：这段本身就活在模板字符串里，再嵌一层 `${}`
 * 只会让人分不清哪个 `$` 是给谁的。
 */
const PLUGIN_SOURCE = `const brand = Symbol.for("yunzai-ng.plugin")
export default {
  name: "${PLUGIN}",
  version: "0.0.1",
  description: "测试用：注册内存 Mock 适配器并挂几条命令",
  groupRules: globalThis.__yzngGroupRules !== false,
  setup(ctx) {
    ctx.registerAdapter(globalThis.__yzngMock)

    ctx.command("#ping").action(e => e.reply("pong"))
    ctx.command("#分片").action(e => e.reply("abcdef", { quote: "Q", splitLength: 2 }))
    ctx.command("#合并").action(e => e.reply("abcdef", { autoForward: true, splitLength: 2 }))
    ctx.command("#谁", { desc: "回显发送者" }).action(e => e.reply("你是 " + e.sender.uid))
    ctx.command("#重启", { master: true }).action(e => e.reply("好的主人"))
    // 故意抛错：验证 command/done 在失败路径同样触发（统计要算成功率）
    ctx.command("#炸").action(() => { throw new Error("故意炸的") })
    ctx.command("#改名").action(async e => {
      const next = await e.prompt({ tip: "要改成什么？" })
      await e.reply(next ? "已改为 " + next.text : "没等到")
    })
    // 处理途中把提供适配器的插件（就是自己）重载掉，再回复：#更新插件 更新了适配器插件时就是这样
    ctx.command("#换号").action(async e => {
      const before = e.bot
      await globalThis.__yzngReload()
      globalThis.__yzngStale = before.closed
      await e.reply("重连后照样回得出来")
    })

    // 改写型中间件：验证改写 message 后 refresh() 的结果确实被命令路由看见
    ctx.middleware(async (e, next) => {
      if (e.kind === "message" && e.text === "喵ping") {
        e.message = [{ type: "text", text: "#ping" }]
        e.refresh()
      }
      await next()
    })
    // 仿米游社插件：中间件把 * 开头的改写成 # 开头，群前缀须在它之前剥掉
    ctx.middleware(async (e, next) => {
      if (e.kind === "message" && e.text.startsWith("*")) e.text = "#" + e.text.slice(1)
      await next()
    })
  },
  [brand]: true
}
`

/** 当前用例的应用实例 */
let current: App | undefined
/** 当前用例的临时主目录 */
let root: string | undefined

/** 一套跑起来的应用与它的 Mock 适配器 */
interface Fixture {
  /** 应用实例，已 `start()` */
  app: App
  /** Mock 适配器 */
  mock: MockAdapter
}

/**
 * 建主目录、写夹具插件、起应用
 * @param extra 追加到 `config/yunzai.yaml` 的 YAML 片段
 * @param mockOpts Mock 适配器选项
 * @returns 应用与 Mock 适配器（应用已启动，但还没有账号）
 */
async function boot(extra = "", mockOpts: MockAdapterOptions = {}): Promise<Fixture> {
  const home = await mkdtemp(join(tmpdir(), "yzng-runtime-"))
  root = home
  await mkdir(join(home, "config"), { recursive: true })
  await writeFile(join(home, "config", "yunzai.yaml"), `store:\n  driver: memory\n  sqlite: false\n${extra}`, "utf8")
  await mkdir(join(home, "plugins", PLUGIN), { recursive: true })
  await writeFile(join(home, "plugins", PLUGIN, "index.js"), PLUGIN_SOURCE, "utf8")

  const mock = createMockAdapter(mockOpts)
  shared().__yzngMock = mock.provider

  const app = await createApp({
    home,
    version: "9.9.9-test",
    console: false,
    watchConfig: false,
    stopTimeout: 300
  })
  current = app

  const report = await app.start()
  expect(report.failed).toEqual([])
  expect(report.loaded).toEqual([PLUGIN])
  return { app, mock }
}

/**
 * 给应用加一个 Mock 账号并等它上线
 * @param app 应用
 * @param selfId 账号 id
 * @returns 账号记录 id
 */
async function login(app: App, selfId = "10000"): Promise<string> {
  const record = await app.runtime.accounts.create("mock", { selfId })
  expect(app.runtime.accounts.get(record.id)?.status).toBe("online")
  return record.id
}

// 每条都起一个真实例；首条还要等整个内核第一次 import，机器忙时会越过缺省的 5 秒
vi.setConfig({ testTimeout: 20_000 })

afterEach(async () => {
  await current?.stop()
  current = undefined
  delete shared().__yzngMock
  if (root) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe("installRuntime 装配", () => {
  it("把五个接缝和四个视图都换成真实现", async () => {
    const { app } = await boot()

    // 接缝：换的是同一个对象而不是又包一层，插件拿到的就是这几个注册表本身
    expect(app.hooks.commands).toBe(app.runtime.router)
    expect(app.hooks.middlewares).toBe(app.runtime.middlewares)
    expect(app.hooks.tasks).toBe(app.runtime.scheduler)
    expect(app.hooks.render).toBe(app.runtime.renderers)
    expect(app.hooks.adapters).toBe(app.runtime.adapters)

    expect(app.subsystems.adapters).toBe(app.runtime.adapters)
    expect(app.subsystems.bots).toBe(app.runtime.bots)
    expect(app.subsystems.accounts).toBe(app.runtime.accounts)
    // registries 是新造的闭包，只能验行为：夹具插件注册了 8 条命令
    expect(app.subsystems.registries.commands()).toHaveLength(8)

    // AppView 是活的：装配期填的子系统立刻能从插件那一侧看到
    expect(app.view.adapters.list().map(a => a.id)).toEqual(["mock"])
  })

  it("账号上线后 pickBot 能拿到它，下线后拿不到", async () => {
    const { app } = await boot()
    expect(app.hooks.bots.pick()).toBeUndefined()

    const id = await login(app)

    const bot = app.hooks.bots.pick()
    expect(bot?.selfId).toBe("10000")
    // 记录 id 与平台 selfId 两种写法都要能查到
    expect(app.hooks.bots.pick(id)?.selfId).toBe("10000")
    expect(app.hooks.bots.pick("10000")).toBe(bot)
    expect(app.view.bots.size).toBe(1)

    await app.runtime.accounts.disconnect(id, "用例主动断开")
    expect(app.view.bots.size).toBe(0)
    expect(app.hooks.bots.pick()).toBeUndefined()
  })
})

describe("消息链路", () => {
  it("私聊收到 #ping 回 pong", async () => {
    const { app, mock } = await boot()
    await login(app)

    mock.driver.receivePrivate("#ping")

    const [reply] = await mock.waitForSend()
    expect(reply?.text).toBe("pong")
    expect(reply?.target).toEqual({ scene: "private", uid: "20000" })
  })

  it("群里收到 #ping 回到群里", async () => {
    const { app, mock } = await boot()
    await login(app)

    mock.driver.receiveGroup("#ping", { gid: "800001", uid: "20001" })

    const [reply] = await mock.waitForSend()
    expect(reply?.text).toBe("pong")
    expect(reply?.target).toEqual({ scene: "group", gid: "800001" })
  })

  it("事件字段被内核补全：发送者、selfId 都对得上", async () => {
    const { app, mock } = await boot()
    await login(app, "10086")

    mock.driver.receivePrivate("#谁", { uid: "20002" })

    const [reply] = await mock.waitForSend()
    expect(reply?.text).toBe("你是 20002")
    expect(reply?.selfId).toBe("10086")
  })

  it("没有前缀的消息不进命令路由", async () => {
    const { app, mock } = await boot()
    await login(app)

    // 先发一条不带前缀的，再发一条带前缀的；等到后者的回复时前者早已走完
    mock.driver.receivePrivate("ping")
    mock.driver.receivePrivate("#ping")

    await mock.waitForSend()
    expect(mock.texts).toEqual(["pong"])
  })

  it("中间件改写消息后，路由按改写后的内容匹配", async () => {
    const { app, mock } = await boot()
    await login(app)

    mock.driver.receivePrivate("喵ping")

    const [reply] = await mock.waitForSend()
    expect(reply?.text).toBe("pong")
  })

  it("仅主人命令对非主人静默，对主人生效", async () => {
    const { app, mock } = await boot("bot:\n  masterQQ:\n    - '30000'\n")
    await login(app)
    expect(app.policy.isMaster("30000")).toBe(true)

    mock.driver.receivePrivate("#重启", { uid: "20000" })
    mock.driver.receivePrivate("#重启", { uid: "30000" })

    await mock.waitForSend()
    // 非主人那条既不回复也不报错 —— 有权限提示的话这里会是两条
    expect(mock.texts).toEqual(["好的主人"])
  })

  it("e.prompt() 能等到同会话的下一条消息", async () => {
    const { app, mock } = await boot()
    await login(app)

    mock.driver.receivePrivate("#改名")
    const [tip] = await mock.waitForSend()
    expect(tip?.text).toBe("要改成什么？")

    // 必须等待至等待者确实登记完成：waitForSend 在 driver.sendMessage 中即 resolve，
    // 此时插件尚未从 `await e.reply(tip)` 返回，更未进入 prompts.wait()。
    // 若在此时投入答案，prompts.offer() 找不到等待者，该消息将进入命令路由并被丢弃。
    await vi.waitFor(() => expect(app.runtime.prompts.pending).toBe(1))

    // 这条会被 prompt 截住，不进命令路由（否则会当成未知命令丢掉）
    mock.driver.receivePrivate("小明")
    const sends = await mock.waitForSend(2)
    expect(sends[1]?.text).toBe("已改为 小明")
    expect(app.runtime.prompts.pending).toBe(0)
  })

  it("自身消息照常处理 —— 要不要投进来由适配器决定", async () => {
    const { app, mock } = await boot()
    await login(app)

    mock.driver.receivePrivate("#ping", { uid: "10000" })
    mock.driver.receivePrivate("#ping", { uid: "20000" })

    // 内核不再判自身消息：适配器不投，这里就收不到；投了就当普通消息处理
    const sends = await mock.waitForSend(2)
    expect(sends.map(one => one.text)).toEqual(["pong", "pong"])
  })
})

describe("适配器生命周期", () => {
  /*
   * 处理途中账号重连，回复照样发得出去
   *
   * 真实例子：`#更新插件` 更新了 adapter-napcat 并重载它，账号随之断开重连，命令最后那句
   * 「已重载」用的还是事件构造时的 Bot —— 它已关闭，报「账号已断开，这个 Bot 句柄失效了」。
   */
  it("命令处理途中适配器插件被重载，e.reply 换用同一账号的新 Bot", async () => {
    const { app, mock } = await boot()
    await login(app)
    const g = globalThis as unknown as { __yzngReload?: () => Promise<boolean>; __yzngStale?: boolean }
    g.__yzngReload = () => app.plugins.reload(PLUGIN)
    try {
      mock.driver.receivePrivate("#换号")

      const [reply] = await mock.waitForSend()
      expect(reply?.text).toBe("重连后照样回得出来")
      // 确认真的经历了一次失效：事件起初那个 Bot 已关闭，重连建了一个新驱动
      expect(g.__yzngStale).toBe(true)
      expect(mock.driver.disconnects).toBe(1)
    } finally {
      delete g.__yzngReload
      delete g.__yzngStale
    }
  })

  it("适配器插件卸载后账号自动下线", async () => {
    const { app, mock } = await boot()
    const id = await login(app)
    expect(app.view.bots.size).toBe(1)

    await app.plugins.unload(PLUGIN)

    // 应当同步完整摘除：插件卸载后 pickBot 立即不能再给出该账号
    expect(app.view.bots.size).toBe(0)
    expect(app.hooks.bots.pick()).toBeUndefined()
    expect(app.view.adapters.list()).toEqual([])

    const state = app.runtime.accounts.get(id)
    expect(state?.status).toBe("offline")
    expect(state?.error).toContain("已卸载")
    await vi.waitFor(() => expect(mock.driver.disconnects).toBe(1))

    // 账号记录本身还在：适配器插件装回来就该自动连上，不该要求用户重新加账号
    expect(app.runtime.accounts.list()).toHaveLength(1)
  })

  /*
   * 承接上一条：记录留着，就得真的动得了
   *
   * `update()` 原先在方法开头无条件取适配器，于是插件一卸载，这个号的备注与重连策略
   * 也一并锁死，而报的是「适配器 mock 未注册」—— 与使用者想做的事毫无字面联系。
   * 面板的账号编辑框正是据此写着「备注与重连策略不经适配器」。
   */
  it("适配器插件卸载后，备注与重连策略仍改得动，config 仍拒绝", async () => {
    const { app } = await boot()
    const record = await app.runtime.accounts.create("mock", { selfId: "10000" }, "原备注", false)
    await app.plugins.unload(PLUGIN)

    const next = await app.runtime.accounts.update(record.id, { label: "改过的", retry: { limit: 3 } })
    expect(next.label).toBe("改过的")
    expect(next.retry).toEqual({ limit: 3 })

    // config 仍须经适配器校验：没有 accountSchema 就无从判断填进来的东西对不对，
    // 收下它等于把一份没人看过的配置写进记录里
    await expect(app.runtime.accounts.update(record.id, { config: { selfId: "10001" } })).rejects.toThrow("未注册")
  })

  it("适配器报告下线时走完整下线流程", async () => {
    const { app, mock } = await boot()
    const id = await login(app)

    mock.driver.goOffline("对端关闭了连接")

    // 等待状态而不是等待 `bots.size`：size 仅统计在线门面，而 goOffline() 已同步将
    // driver.online 置为 false，首次轮询即成立 —— 其时异步的下线流程尚未执行。
    await vi.waitFor(() => expect(app.runtime.accounts.get(id)?.status).toBe("offline"))
    // total 统计的是注册表中真实存在的条目，方可验证门面确实已被摘除
    expect(app.runtime.bots.total).toBe(0)
    expect(app.hooks.bots.pick()).toBeUndefined()
    expect(app.runtime.accounts.get(id)?.error).toBe("对端关闭了连接")
    expect(mock.driver.disconnects).toBe(1)
  })

  it("回复分片复用原消息 id，仅第一片显示引用；自动转发也保留回复锚点", async () => {
    const { app, mock } = await boot()
    await login(app)
    const a = mock.driver.receivePrivate("#分片")
    await mock.waitForSend(3)
    expect(mock.sent.map(s => s.opts)).toEqual([{ replyTo: a.messageId, quote: "Q" }, { replyTo: a.messageId }, { replyTo: a.messageId }])
    const b = mock.driver.receivePrivate("#合并")
    await mock.waitForSend(4)
    expect(mock.sent[3]?.opts).toEqual({ replyTo: b.messageId })
    expect(mock.sent[3]?.nodes).toHaveLength(3)
  })

  it("不可恢复的下线清理驱动并保留错误，手动重连仍可用", async () => {
    const { app, mock } = await boot(`adapter:
  reconnectInterval: 60ms
`)
    const id = await login(app)
    mock.driver.goOffline("机器人已下架", false)
    await vi.waitFor(() => expect(app.runtime.accounts.get(id)?.status).toBe("error"))
    expect(app.runtime.bots.total).toBe(0)
    expect(app.runtime.accounts.get(id)?.error).toBe("机器人已下架")
    await new Promise(r => setTimeout(r, 200))
    expect(mock.drivers).toHaveLength(1)
    await app.runtime.accounts.reconnect(id)
    expect(app.runtime.accounts.get(id)?.status).toBe("online")
  })

  it("重连后旧驱动迟到的下线上报不影响新连接", async () => {
    const { app, mock } = await boot()
    const id = await login(app)
    const stale = mock.driver

    await app.runtime.accounts.reconnect(id)
    await vi.waitFor(() => expect(mock.drivers).toHaveLength(2))
    await vi.waitFor(() => expect(app.runtime.accounts.get(id)?.status).toBe("online"))

    stale.goOffline("旧 socket 晚到的 close")
    await new Promise(r => setTimeout(r, 50))
    expect(app.runtime.accounts.get(id)?.status).toBe("online")
    expect(app.view.bots.size).toBe(1)
    expect(mock.drivers[1]!.disconnects).toBe(0)
  })

  it("连接失败的账号不进 Bot 注册表，状态是 error", async () => {
    const { app, mock } = await boot("", { failConnect: "Mock 就是不让连" })

    const record = await app.runtime.accounts.create("mock", { selfId: "10000" })

    const state = app.runtime.accounts.get(record.id)
    expect(state?.status).toBe("error")
    expect(state?.error).toContain("Mock 就是不让连")
    expect(app.view.bots.size).toBe(0)
    // 驱动建出来了、连过一次、也被收拾掉了 —— 不能留一个没人引用还在收消息的幽灵
    expect(mock.driver.connects).toBe(1)
    expect(mock.driver.disconnects).toBe(1)
  })

  // 早先 connecting 期间报的下线只改了个字段，随即被 online 盖掉：显示在线、却再不重连
  it("connect() 返回前就报了下线：不显示在线，照常排重连", async () => {
    const { app, mock } = await boot("adapter:\n  reconnectInterval: 60ms\n", { dropDuringConnect: true })
    const record = await app.runtime.accounts.create("mock", { selfId: "10000" })
    // 每次重连新建一个驱动
    await vi.waitFor(() => expect(mock.drivers.length).toBeGreaterThan(1), { timeout: 5000, interval: 50 })
    expect(app.runtime.accounts.get(record.id)?.status).not.toBe("online")
  })
  it("适配器判定重连无用（retryable: false）时不排重连，停在 error", async () => {
    const { app, mock } = await boot("adapter:\n  reconnectInterval: 60ms\n", { failConnect: "机器人已封禁", failRetryable: false })
    const record = await app.runtime.accounts.create("mock", { selfId: "10000" })
    await new Promise(r => setTimeout(r, 400))
    expect(mock.driver.connects).toBe(1)
    expect(app.runtime.accounts.get(record.id)?.status).toBe("error")
    expect(app.loggerHub.tail({ level: "warn" }).some(r => r.msg.includes("不再自动重连"))).toBe(true)
  })
  it("重连次数达到上限后停止自动重连，并把原因说清", async () => {
    // 上限取 1：第一次失败排一次重试，那一次再失败即超限
    // 间隔显式压到 60ms —— 不写就吃缺省的 5 秒，这条用例便押在「5 秒带抖动仍小于超时」上，
    // 而它测的是「超限之后说了什么」，与等多久无关
    const { app } = await boot("adapter:\n  reconnectLimit: 1\n  reconnectInterval: 60ms\n", {
      failConnect: "Mock 就是不让连"
    })
    const record = await app.runtime.accounts.create("mock", { selfId: "10000" })

    const gaveUp = async (): Promise<string | undefined> =>
      app.loggerHub.tail({ level: "warn" }).find(r => r.msg.includes("停止自动重连"))?.msg

    // 间隔带 ±25% 抖动，故给足余量；这里等的是「放弃」那一条日志
    await vi.waitFor(async () => expect(await gaveUp()).toBeDefined(), { timeout: 10_000, interval: 100 })

    const line = (await gaveUp()) ?? ""
    // 三样都要有：上限值、最后一次的错误、以及怎么恢复 —— 少了最后一样，
    // 使用者看到的就是「账号一直离线且日志再无动静」
    expect(line).toContain("已达 1 次")
    expect(line).toContain("Mock 就是不让连")
    expect(line).toContain("adapter.reconnectLimit")

    // 状态留在 error 上，不改成别的：面板上仍要显示「连不上，最后的错误是什么」
    expect(app.runtime.accounts.get(record.id)?.status).toBe("error")
    expect(app.runtime.accounts.get(record.id)?.retries).toBeGreaterThan(1)
  }, 15_000)

  it("手动重连把失败计数归零 —— 否则达到上限后那个按钮点了没反应", async () => {
    // 同上，间隔压到 60ms：这条测的是「归零」，不该为了等缺省的 5 秒而多跑五秒
    const { app } = await boot("adapter:\n  reconnectLimit: 1\n  reconnectInterval: 60ms\n", {
      failConnect: "Mock 就是不让连"
    })
    const record = await app.runtime.accounts.create("mock", { selfId: "10000" })

    await vi.waitFor(
      () => expect(app.runtime.accounts.get(record.id)?.retries ?? 0).toBeGreaterThan(1),
      { timeout: 10_000, interval: 100 }
    )

    // `retries` 只在连接成功那一刻归零（见 accounts.ts 的 #doConnect），故手动入口必须自己清 ——
    // 不清的话这次手动连接一失败就又判超限，而使用者刚刚才明确要求「再试一次」
    await app.runtime.accounts.reconnect(record.id).catch(() => undefined)
    expect(app.runtime.accounts.get(record.id)?.retries).toBe(1)
  }, 15_000)

  it("上限缺省为 5 次，而不是一直重连", async () => {
    const { app } = await boot()
    // 0 仍是合法值（一直重连），但不再是缺省 —— 连不上的号该停下来等人看，别把日志刷走
    expect(app.config.get().adapter.reconnectLimit).toBe(5)
  })

  it("退避三项的缺省值：5 秒起、1 分顶、不退避", async () => {
    const { app } = await boot()
    const { adapter } = app.config.get()
    expect(adapter.reconnectInterval).toBe("5s")
    expect(adapter.reconnectMaxInterval).toBe("1m")
    // 倍率 1 即每次都等 5 秒。对端多半是本机的 NapCat，几秒就回来，退避只是白等
    expect(adapter.reconnectFactor).toBe(1)
  })

  /*
   * 逐账号覆盖的三条用例
   *
   * 全局设 0（一直重连），只有这个账号自己填了上限 —— 于是「放弃」那条日志只可能来自
   * 账号那一层。反过来写（全局设上限、账号设 0）测不出优先级：日志里同样只有一条，
   * 而它究竟来自哪一层看不出来。
   */
  it("账号自己填的上限优先于全局配置", async () => {
    const { app } = await boot("adapter:\n  reconnectLimit: 0\n  reconnectInterval: 60ms\n", {
      failConnect: "Mock 就是不让连"
    })
    await app.runtime.accounts.create("mock", { selfId: "10000" }, undefined, true, { limit: 1 })

    const gaveUp = (): string | undefined =>
      app.loggerHub.tail({ level: "warn" }).find(r => r.msg.includes("停止自动重连"))?.msg

    await vi.waitFor(() => expect(gaveUp()).toBeDefined(), { timeout: 10_000, interval: 50 })
    expect(gaveUp() ?? "").toContain("已达 1 次")
    // 提示要指向账号那一项，而不是让人去改一个改了也没用的全局配置
    expect(gaveUp() ?? "").toContain("这个账号")
    expect(gaveUp() ?? "").not.toContain("adapter.reconnectLimit")
  }, 15_000)

  it("账号只填上限时，退避三项仍跟随全局 —— 逐字段回落而非整套接管", async () => {
    /*
     * 全局把首次间隔设成 60ms，账号只填 limit。若回落是「整套二选一」，这个账号会用回
     * 内置的 2 秒起步，于是三次失败要等 6 秒以上，这条用例会超时 —— 那正是判据。
     */
    const { app } = await boot("adapter:\n  reconnectInterval: 60ms\n  reconnectFactor: 1\n", {
      failConnect: "Mock 就是不让连"
    })
    const record = await app.runtime.accounts.create("mock", { selfId: "10000" }, undefined, true, { limit: 3 })

    await vi.waitFor(() => expect(app.runtime.accounts.get(record.id)?.retries ?? 0).toBeGreaterThan(3), {
      timeout: 3_000,
      interval: 20
    })
  }, 10_000)

  it("清掉账号的覆盖（retry: null）之后回到跟随全局", async () => {
    const { app } = await boot("adapter:\n  reconnectInterval: 60ms\n", { failConnect: "Mock 就是不让连" })
    const record = await app.runtime.accounts.create("mock", { selfId: "10000" }, undefined, false, { limit: 1 })
    expect(record.retry).toEqual({ limit: 1 })

    const cleared = await app.runtime.accounts.update(record.id, { retry: null })
    // 字段整个消失而非留一个空对象：留着的话「有没有覆盖」得靠看里面有几个键来判断
    expect(cleared.retry).toBeUndefined()
  })

  it("账号被 disable 后事件不再进管线", async () => {
    const { app, mock } = await boot()
    const id = await login(app)

    await app.runtime.accounts.setEnabled(id, false)
    expect(app.view.bots.size).toBe(0)

    // 宿主的 signal 已经 abort，submit() 会直接丢掉
    mock.driver.receivePrivate("#ping")
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(mock.sent).toEqual([])
  })

  it("断开一个仍处于 connect() 等待中的账号：先 abort 再等待，不会被阻塞", async () => {
    const { app } = await boot()

    // 被动接入的适配器（反向 WS、HTTP 上报）的 connect() 即为此形态：持续等待
    // 对端连入。disconnect() 若先 await 该 promise 再 abort，便会一直等到
    // 该等待自身超时为止 —— 表现为 Ctrl-C 之后进程半分钟无法退出
    const mock = createMockAdapter({ id: "blocking" })
    const provider = {
      ...mock.provider,
      id: "blocking",
      async createBot(account: unknown, host: Parameters<AdapterProvider["createBot"]>[1]) {
        const base = await mock.provider.createBot(account as never, host)
        // 用原型委托而不是展开：`online` 是 getter，展开会把它压成一个定值
        return Object.create(base, {
          connect: {
            value: () =>
              new Promise<void>((_resolve, reject) => {
                host.signal.addEventListener("abort", () => reject(new Error("账号已停用")), { once: true })
              })
          }
        }) as Awaited<ReturnType<AdapterProvider["createBot"]>>
      }
    } as unknown as AdapterProvider

    app.runtime.adapters.register(provider, PLUGIN)
    // 建为禁用态，否则 create() 自身即会阻塞于 connect() 上
    const record = await app.runtime.accounts.create("blocking", { selfId: "10000" }, undefined, false)

    void app.runtime.accounts.connect(record.id)
    await vi.waitFor(() => expect(app.runtime.accounts.get(record.id)?.status).toBe("connecting"))

    const started = Date.now()
    await app.runtime.accounts.disconnect(record.id, "用例主动断开")
    expect(Date.now() - started).toBeLessThan(1000)
    expect(app.runtime.accounts.get(record.id)?.status).toBe("disabled")
  })

  it("被 abort 打断的连接不算失败，不会排一个没人清的重连", async () => {
    const { app } = await boot()

    const mock = createMockAdapter({ id: "blocking2" })
    const provider = {
      ...mock.provider,
      id: "blocking2",
      async createBot(account: unknown, host: Parameters<AdapterProvider["createBot"]>[1]) {
        const base = await mock.provider.createBot(account as never, host)
        return Object.create(base, {
          connect: {
            value: () =>
              new Promise<void>((_resolve, reject) => {
                host.signal.addEventListener("abort", () => reject(new Error("账号已停用")), { once: true })
              })
          }
        }) as Awaited<ReturnType<AdapterProvider["createBot"]>>
      }
    } as unknown as AdapterProvider

    app.runtime.adapters.register(provider, PLUGIN)
    const record = await app.runtime.accounts.create("blocking2", { selfId: "10001" }, undefined, false)

    void app.runtime.accounts.connect(record.id)
    await vi.waitFor(() => expect(app.runtime.accounts.get(record.id)?.status).toBe("connecting"))
    await app.runtime.accounts.disconnect(record.id, "用例主动断开")

    // 状态是"已禁用"而不是"error"：主动断开不是连接失败。若这里变成 error，
    // 说明重连也被排上了 —— 而 disconnect 的清定时器早就跑过，那个定时器没人清
    const state = app.runtime.accounts.get(record.id)
    expect(state?.status).toBe("disabled")
    expect(state?.error).toBeUndefined()

    // 再等一会儿，确认没有定时器把它重新连起来
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(app.runtime.accounts.get(record.id)?.status).toBe("disabled")
  })

  it("停机时断开全部账号", async () => {
    const { app, mock } = await boot()
    await login(app)

    await app.stop()

    expect(app.view.bots.size).toBe(0)
    expect(mock.driver.disconnects).toBe(1)
    expect(mock.driver.online).toBe(false)
  })
})

describe("群规则", () => {
  /**
   * 发一串消息，再补一条私聊 `#ping`，等够预期条数后返回全部回复（已排序）
   *
   * 末尾那条恒能回复；等够之后再让一拍，被拦下的那几条若漏了出来，会让条数多于预期。
   * @param mock Mock 适配器
   * @param send 发消息
   * @param expected 预期回复条数，含末尾的 pong
   * @returns 回复文本，排过序
   */
  const repliesOf = async (mock: MockAdapter, send: () => void, expected: number): Promise<string[]> => {
    send()
    mock.driver.receivePrivate("#ping")
    await mock.waitForSend(expected)
    await new Promise(resolve => setTimeout(resolve, 50))
    return [...mock.texts].sort()
  }

  it("全局前缀：群里不带前缀不理，带了照常；私聊不受影响", async () => {
    const { app, mock } = await boot("scope:\n  prefix: [小云, 阿云]\n")
    await login(app)
    const texts = await repliesOf(mock, () => {
      mock.driver.receiveGroup("#谁", { gid: "800001", uid: "20001" })
      mock.driver.receiveGroup("小云 #谁", { gid: "800001", uid: "20002" })
      mock.driver.receiveGroup("阿云#谁", { gid: "800001", uid: "20009" })
    }, 3)
    expect(texts).toEqual(["pong", "你是 20002", "你是 20009"].sort())
  })

  it("群前缀在中间件之前剥掉：中间件改写的 * 写法照常命中，% 不被内核映射", async () => {
    const { app, mock } = await boot("scope:\n  prefix: 小云\n")
    await login(app)
    const texts = await repliesOf(mock, () => {
      mock.driver.receiveGroup("小云*谁", { gid: "800001", uid: "20020" })
      mock.driver.receiveGroup("小云 %谁", { gid: "800001", uid: "20021" })
      // @机器人 之后的文本段常以空格开头
      mock.driver.receiveGroup(" 小云 #谁", { gid: "800001", uid: "20023", atMe: true })
    }, 3)
    expect(texts).toEqual(["pong", "你是 20020", "你是 20023"].sort())
  })

  it("只去掉群前缀及其前后的空格，指令里的空格原样交给插件", async () => {
    const { app, mock } = await boot("scope:\n  prefix: 小云\n")
    await login(app)
    const seen: Array<{ text: string; message: string }> = []
    app.events.on("message", e => {
      if (!e.isGroup) return
      const message = e.message.map(s => (s.type === "text" ? s.text : "")).join("")
      seen.push({ text: e.text, message })
    })
    mock.driver.receiveGroup("  小云  #帮 助", { gid: "800001", uid: "20022" })
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    expect(seen[0]).toEqual({ text: "#帮 助", message: "#帮 助" })
  })

  it("群前缀与机器人昵称是同一个词时照常响应", async () => {
    const { app, mock } = await boot("bot:\n  nickname: [小云]\nscope:\n  prefix: 小云\n")
    await login(app)
    const texts = await repliesOf(mock, () => {
      mock.driver.receiveGroup("小云#谁", { gid: "800001", uid: "20012" })
      mock.driver.receiveGroup("#谁", { gid: "800001", uid: "20013" })
    }, 2)
    expect(texts).toEqual(["pong", "你是 20012"].sort())
  })

  it("群规则优先：本群不要前缀时直接发 #命令", async () => {
    const yaml =
      "scope:\n  prefix: 小云\n  rules:\n    - account: '*'\n      groups: ['800002']\n      prefixMode: none\n"
    const { app, mock } = await boot(yaml)
    await login(app)
    const texts = await repliesOf(mock, () => {
      mock.driver.receiveGroup("#谁", { gid: "800002", uid: "20003" })
      mock.driver.receiveGroup("#谁", { gid: "800001", uid: "20004" })
    }, 2)
    expect(texts).toEqual(["pong", "你是 20003"].sort())
  })

  it("全局禁用单条命令；某个群套用「放开」套餐后照常响应", async () => {
    const yaml =
      "scope:\n  disabled:\n    - 'mock-adapter:#谁'\n  presets:\n    - name: 放开\n      ownDisabled: true\n      disabled: []\n  rules:\n" +
      "    - account: '10000'\n      groups: ['800003']\n      preset: 放开\n"
    const { app, mock } = await boot(yaml)
    await login(app)
    const texts = await repliesOf(mock, () => {
      mock.driver.receiveGroup("#谁", { gid: "800001", uid: "20005" })
      mock.driver.receiveGroup("#谁", { gid: "800003", uid: "20006" })
      mock.driver.receivePrivate("#谁", { uid: "20007" })
    }, 3)
    expect(texts).toEqual(["pong", "你是 20006", "你是 20007"].sort())
  })

  it("适配器插件没声明 groupRules 时，它的机器人在群里不受群配置约束", async () => {
    ;(globalThis as Record<string, unknown>).__yzngGroupRules = false
    try {
      const { app, mock } = await boot("scope:\n  prefix: 小云\n  disabled: ['mock-adapter:#谁']\n")
      await login(app)
      const texts = await repliesOf(mock, () => mock.driver.receiveGroup("#谁", { gid: "800001", uid: "20011" }), 2)
      expect(texts).toEqual(["pong", "你是 20011"].sort())
    } finally {
      delete (globalThis as Record<string, unknown>).__yzngGroupRules
    }
  })

  it("指名账号的「全部群」规则只管那个号", async () => {
    const yaml =
      "scope:\n  rules:\n    - account: '99999'\n      ownDisabled: true\n      disabled: [mock-adapter]\n"
    const { app, mock } = await boot(yaml)
    await login(app)
    const texts = await repliesOf(mock, () => mock.driver.receiveGroup("#谁", { gid: "800004", uid: "20008" }), 2)
    expect(texts).toEqual(["pong", "你是 20008"].sort())
  })
})

/*
 * 埋点与统计事件
 *
 * 走完整真实链路而非单测分发器：这几条断言的价值全在「默认配置下、真实日志级别下
 * 看得见」——而那恰恰是被 `isLevelEnabled("debug")` 包住时测不出来的那一类缺陷。
 * 只 mock 一个 logger 去断言「调用过 info」并不能说明默认级别下它会被记下。
 */
describe("埋点与统计事件", () => {
  it("收到的消息记明协议、账号与脱敏正文摘要", async () => {
    const { app, mock } = await boot()
    await login(app, "10086")

    mock.driver.receivePrivate("#ping 正文样本不应进入日志", { uid: "20007" })
    await mock.waitForSend()

    await vi.waitFor(() => expect(app.loggerHub.tail().some(r => r.msg.includes("20007") && r.msg.includes("收到消息"))).toBe(true))
    const line = app.loggerHub.tail().find(r => r.msg.includes("20007") && r.msg.includes("收到消息"))
    expect(line).toBeDefined()
    // 同一进程可同时挂多个平台的多个号，缺了这一段就答不出「这条是哪个号收到的」
    expect(line?.msg).toContain("[mock:10086]")
    expect(line?.msg).toContain("[私聊]")
    expect(line?.level).toBe("info")
    expect(app.loggerHub.tail().some(r => r.msg.includes("正文样本不应进入日志"))).toBe(true)
  })

  it("正文摘要可以关闭；来源和段数仍保留", async () => {
    const { app, mock } = await boot(`log:
  messageContent: false
`)
    await login(app)
    mock.driver.receivePrivate("不写出的正文", { uid: "20011" })
    await vi.waitFor(() => {
      const line = app.loggerHub.tail({ level: "mark" }).find(r => r.msg.includes("20011"))
      expect(line?.msg).toContain("收到消息（1 段）")
      expect(line?.msg).not.toContain("不写出的正文")
    })
  })

  it("仅旁听的普通消息进 mark；监听器就地回复仍进 info", async () => {
    const { app, mock } = await boot()
    await login(app)
    app.events.on("message", async e => { if (e.sender.uid === "20012") await e.reply("已接收") })
    mock.driver.receivePrivate("普通文本", { uid: "20011" })
    mock.driver.receivePrivate("普通文本", { uid: "20012" })
    await vi.waitFor(() => {
      const lines = app.loggerHub.tail({ level: "mark" }).filter(r => r.msg.includes("收到消息"))
      expect(lines.find(r => r.msg.includes("20011"))?.level).toBe("mark")
      expect(lines.find(r => r.msg.includes("20012"))?.level).toBe("info")
    })
  })

  it("命令命中与处理完毕都记在 info 级 —— 默认级别下看得见", async () => {
    const { app, mock } = await boot()
    await login(app)

    mock.driver.receivePrivate("#ping")
    await mock.waitForSend()

    // 取 info 及以上，模拟默认配置下使用者实际看到的内容
    await vi.waitFor(() => {
      const msgs = app.loggerHub.tail({ level: "info" }).map(r => r.msg)
      expect(msgs.some(m => m.includes("命令命中 mock-adapter:#ping"))).toBe(true)
      expect(msgs.some(m => /命令 mock-adapter:#ping 处理完毕，耗时 \d+ms/.test(m))).toBe(true)
    })
  })

  it("命令跑完发 command/done，带插件、命令、耗时与成功标记", async () => {
    const { app, mock } = await boot()
    await login(app)

    const seen: CommandDoneInfo[] = []
    app.events.on("command/done", (_e, info) => void seen.push(info))

    mock.driver.receivePrivate("#ping")
    await mock.waitForSend()

    await vi.waitFor(() => expect(seen).toHaveLength(1))
    expect(seen[0]).toMatchObject({ plugin: PLUGIN, command: "#ping", ok: true })
    expect(seen[0]?.cost).toBeGreaterThanOrEqual(0)
    expect(seen[0]?.error).toBeUndefined()
  })

  it("命令抛错同样发 command/done，且 ok 为假 —— 否则统计出的成功率恒为 100%", async () => {
    const { app, mock } = await boot()
    await login(app)

    const seen: CommandDoneInfo[] = []
    app.events.on("command/done", (_e, info) => void seen.push(info))

    mock.driver.receivePrivate("#炸")

    await vi.waitFor(() => expect(seen).toHaveLength(1))
    expect(seen[0]).toMatchObject({ plugin: PLUGIN, command: "#炸", ok: false })
    expect(seen[0]?.error).toContain("故意炸的")
    // 失败也要有耗时：统计「平均耗时」时若失败那次缺项，均值会偏向成功的快路径
    expect(seen[0]?.cost).toBeGreaterThanOrEqual(0)
  })

  it("消息发出后发 message/sent，带目标、段数与图文构成", async () => {
    const { app, mock } = await boot()
    const accountId = await login(app, "10010")

    const seen: MessageSentInfo[] = []
    app.events.on("message/sent", info => void seen.push(info))

    mock.driver.receiveGroup("#ping", { gid: "800900", uid: "20008" })
    await mock.waitForSend()

    await vi.waitFor(() => expect(seen).toHaveLength(1))
    expect(seen[0]).toMatchObject({
      accountId,
      adapterId: "mock",
      platform: "mock",
      target: { scene: "group", gid: "800900" },
      segments: 1,
      ok: true
    })
    // 逐类计数而非只记总段数：「图片发不出去」与「文字发不出去」是两类故障
    expect(seen[0]?.kinds).toEqual({ text: 1 })
    expect(seen[0]?.cost).toBeGreaterThanOrEqual(0)
  })

  it("发出的消息也记一行 info —— 只记进来不记出去，一次问答在日志里只剩上半句", async () => {
    const { app, mock } = await boot()
    await login(app, "10011")

    mock.driver.receiveGroup("#ping", { gid: "800901" })
    await mock.waitForSend()

    await vi.waitFor(() => {
      const line = app.loggerHub.tail({ level: "info" }).find(r => r.msg.includes("已发出"))
      expect(line).toBeDefined()
      expect(line?.msg).toContain("[mock:10011]")
      expect(line?.msg).toContain("text×1")
    })
  })
})
