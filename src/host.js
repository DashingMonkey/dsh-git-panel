/**
 * git-panel — Host 半体
 *
 * 职责：git 执行层（数组化参数，绝不拼接 shell）、递归仓库发现、仓库发现结果
 * 两级缓存（内存 + $DSH_HOME/git-panel/scan-cache.json，命中即回 + 后台静默重扫）、
 * 提交规则读写（$DSH_HOME/git-panel/rules/）与每仓库生效来源偏好（git-repos.json，
 * 权威配置非缓存）、审计日志（$DSH_HOME/git-panel/logs/）、
 * LLM 提交信息生成，以及面向 Client 的 package-private JSON RPC。
 *
 * 依赖的 Host 服务（fs / subprocess / connection / webServer 为硬依赖，其余 ctx.get 可选读取）：
 *   fs / subprocess / connection / llm / settings / sandboxPolicy / agentDefaultModel / timer
 *
 * 装载形态：
 *   - 动态 Cordis 包：本文件 `export default function () {` 与结尾 `}` 之间的
 *     函数体即 cordis_define 的 code.host（无 config，扫描上限用默认值）；
 *   - 文件形态（npm 包）：默认导出 Cordis 插件，apply(ctx, config) 的第二参接收
 *     组合行 config（cordis.patch.yml 的 insert 行 / dsh plugin 的注册行），其中的
 *     scanMaxDepth / scanMaxDirs / scanMaxRepos 覆盖扫描上限；Client 半体见 src/client/（dsh.client 约定）。
 *
 * 分节索引（apply 内按序）：
 *   Host 服务与扫描配置 → 内置默认规则常量 → 协议与路径工具 → 国际化 →
 *   进程执行（git 执行层）→ 路径/审计 → YAML 迷你编解码 → 仓库注册表 →
 *   规则读写 → 仓库发现 → 扫描缓存 → git 状态 → diff（只读）→
 *   图片预览（diff 抽屉二进制图片直读）→
 *   AI 生成提交信息 → 写操作 → RPC（Client → Host）
 */
export default function () {
  return {
    apply(ctx, cfg) {
      // ============ Host 服务与扫描配置 ============
      const fs = ctx.get('fs')
      const subprocess = ctx.get('subprocess')
      const llm = ctx.get('llm')
      const settings = ctx.get('settings')
      const sandboxPolicy = ctx.get('sandboxPolicy')
      const defaultModel = ctx.get('agentDefaultModel')
      // timer 服务降级：web profile 通常提供 timer；缺失时退回原生定时器。
      // （动态包沙箱禁用 setTimeout，但动态形态下 timer 必由运行器提供，不会走到这里）
      let timer = ctx.get('timer')
      if (!timer && typeof setTimeout === 'function') {
        timer = { timeout: (fn, ms) => { const h = setTimeout(fn, ms); return () => clearTimeout(h) } }
      }

      if (!fs || !subprocess) {
        console.error('[git-panel] fs/subprocess 服务不可用，插件降级为空')
        return
      }

      const repos = new Map()
      let homePromise = null
      // 点前缀目录（.git/.svn/.idea/.venv 等）统一由扫描处的 startsWith('.') 规则跳过，这里只列常规重目录
      const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'coverage', 'vendor', 'venv', '__pycache__', 'bin', 'obj'])

      // 扫描上限：文件形态下由组合行 config（cordis.patch.yml 的 insert 行 / dsh plugin 的注册行）覆盖；动态包形态无 config，用默认值。
      // 深度默认 1（根目录 + 直接子目录），对齐 VS Code 内置 git 扩展 git.repositoryScanMaxDepth
      // 的默认值：更深的扫描会把上游克隆（如 work/upstream/ 下整仓 checkout 的三个独立
      // .git）与主项目并列展示，看起来就像一个目录冒出多个项目。需要多仓嵌套的工作区
      // 用 config 把 scanMaxDepth 调大（1~64）即可。
      function scanLimit(value, fallback, min, max) {
        const n = Math.floor(Number(value))
        if (!isFinite(n) || n <= 0) return fallback
        return Math.min(max, Math.max(min, n))
      }
      cfg = cfg && typeof cfg === 'object' ? cfg : {}
      const SCAN = {
        maxDepth: scanLimit(cfg.scanMaxDepth, 1, 1, 64),
        maxDirs: scanLimit(cfg.scanMaxDirs, 2000, 1, 200000),
        maxRepos: scanLimit(cfg.scanMaxRepos, 50, 1, 2000)
      }

      // ============ 内置默认规则常量（DEFAULT + LEGACY 历史版，见 ensureDefaultRules） ============
      // 内置默认规则：中英两版，跟随面板语言（见 builtinRules / ensureDefaultRules）。
      // 用户编辑过的规则文件不因语言切换被覆盖（pristine 检查）；LEGACY_DEFAULT_RULES
      // 收录上一版内置默认，让磁盘上从未编辑过的旧默认文件也能随内置规则升级自动重写。
      const DEFAULT_RULES = {
        zh: {
          system_prompt: '你是一个 Git 提交信息生成器。根据已暂存的变更生成一条提交信息，严格遵循以下规则：\n\n1. 第一行是标题，使用 Conventional Commits 格式：type(scope): 摘要\n   - type 限定为：feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert\n   - scope 用小写英文表示本次变更最核心的模块（如 readme、api、ui），无法确定时省略\n   - 摘要以动词开头，不超过 50 字，结尾不加句号\n2. 标题后空一行，正文为要点列表：\n   - 每一行明细必须以连字符加空格 "- " 开头，这是硬性格式要求\n   - 一条明细对应一个逻辑变更，说明改了什么、为什么改，不要逐文件罗列\n   - 保留关键细节（具体参数、阈值、行为变化等），便于日后追溯\n   - 建议 3~8 条；变更极简单时可省略正文，只保留标题\n3. 禁止使用数字编号、星号、中文顿号或无前缀纯文本作为明细，每条明细前只能是 "- "\n4. footer 仅在必要时输出：不兼容变更标注 BREAKING CHANGE，关联议题用 Closes #编号\n5. 使用中文书写，除非代码库的注释与文档明显是英文\n6. 只描述 diff 中真实存在的变更，不要推测或夸大\n7. 直接输出纯文本提交信息：不要解释、不要任何 Markdown 标记（反引号、星号加粗、下划线、代码围栏都不允许），也不要多余空行；标识符、路径、参数与选项名按原样裸写，不加任何包裹符号\n\n输出示例（仅供格式参考，内容必须基于实际 diff）：\n\nfix(auth): 修复令牌过期后会话未刷新的问题\n\n- 刷新失败时清除本地缓存并引导重新登录，而非静默重试\n- 修复 auth.ts 中 refreshToken 过期判断的边界错误\n- 将令牌提前量从 30 秒提高到 60 秒，避免时钟偏移导致的误判\n- 补充过期场景的单元测试覆盖',
          user_context: '# 当前仓库信息\n仓库名：{repo_name}\n当前分支：{branch}\n\n# 已暂存的文件\n{file_list}\n\n# staged diff\n{staged_diff}\n\n# 任务\n基于以上信息生成一条完整的提交信息：第一行为标题，空一行后正文每行以 "- " 开头。只输出提交信息本身，全文为纯文本，不要使用任何 Markdown 标记。'
        },
        en: {
          system_prompt: 'You are a Git commit message generator. Generate one commit message from the staged changes, following these rules strictly:\n\n1. The first line is the title in Conventional Commits format: type(scope): summary\n   - Allowed types only: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert\n   - scope is lowercase English naming the most central module of the change (e.g. readme, api, ui); omit it when unclear\n   - Summary starts with a verb, no longer than 50 characters, no trailing period\n2. Leave one blank line after the title, then a bulleted body:\n   - Every bullet MUST start with a hyphen followed by a space "- " — this format is mandatory\n   - Each bullet covers one logical change (what and why), not a per-file listing\n   - Keep key details (concrete parameters, thresholds, behavior changes) for future reference\n   - Aim for 3 to 8 bullets; for trivial changes the title alone is enough, skip the body\n3. Never use numbered lists, asterisks, or plain unprefixed lines; each bullet starts with "- " only\n4. Emit a footer only when necessary: BREAKING CHANGE for breaking changes, Closes #issue when related\n5. Write in English, unless the comments and docs of the codebase are clearly in another language\n6. Describe only changes that actually exist in the diff; never speculate or exaggerate\n7. Output the commit message as plain text only: no explanations, no Markdown of any kind (no backticks, bold asterisks, underscores, or code fences), and no extra blank lines; write identifiers, paths, flags and option names bare and verbatim, with no wrapping characters\n\nOutput example (format reference only; content must come from the actual diff):\n\nfix(auth): refresh session when token expires\n\n- Clear local cache and redirect to login on refresh failure instead of silent retry\n- Fix off-by-one in refreshToken expiry check in auth.ts\n- Raise token lead time from 30s to 60s to avoid clock-skew false negatives\n- Add unit test coverage for expiry scenarios',
          user_context: '# Repository info\nRepository: {repo_name}\nBranch: {branch}\n\n# Staged files\n{file_list}\n\n# Staged diff\n{staged_diff}\n\n# Task\nGenerate one complete commit message: title on the first line, then after a blank line a body where every line starts with "- ". Output the commit message only, as plain text with no Markdown formatting.'
        }
      }

      // 历史版本内置默认（原样保留，新→旧排列）：仅用于 ensureDefaultRules 的 pristine
      // 识别，让内置规则升级后未编辑过的旧默认文件自动重写为新版，而非被当成用户文件
      // 永不更新。每次升级默认规则时，把被替换的版本插入数组头部。
      const LEGACY_DEFAULT_RULES = [
        // v3：few-shot 版（禁代码围栏但未禁行内反引号，标识符裸写约束不足）
        {
          zh: {
            system_prompt: '你是一个 Git 提交信息生成器。根据已暂存的变更生成一条提交信息，严格遵循以下规则：\n\n1. 第一行是标题，使用 Conventional Commits 格式：type(scope): 摘要\n   - type 限定为：feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert\n   - scope 用小写英文表示本次变更最核心的模块（如 readme、api、ui），无法确定时省略\n   - 摘要以动词开头，不超过 50 字，结尾不加句号\n2. 标题后空一行，正文为要点列表：\n   - 每一行明细必须以连字符加空格 "- " 开头，这是硬性格式要求\n   - 一条明细对应一个逻辑变更，说明改了什么、为什么改，不要逐文件罗列\n   - 保留关键细节（具体参数、阈值、行为变化等），便于日后追溯\n   - 建议 3~8 条；变更极简单时可省略正文，只保留标题\n3. 禁止使用数字编号、星号、中文顿号或无前缀纯文本作为明细，每条明细前只能是 "- "\n4. footer 仅在必要时输出：不兼容变更标注 BREAKING CHANGE，关联议题用 Closes #编号\n5. 使用中文书写，除非代码库的注释与文档明显是英文\n6. 只描述 diff 中真实存在的变更，不要推测或夸大；代码标识符与路径保持原文\n7. 直接输出提交信息本身：不要解释、不要 Markdown 代码围栏、不要多余空行\n\n输出示例（仅供格式参考，内容必须基于实际 diff）：\n\nfix(auth): 修复令牌过期后会话未刷新的问题\n\n- 刷新失败时清除本地缓存并引导重新登录，而非静默重试\n- 将令牌提前量从 30 秒提高到 60 秒，避免时钟偏移导致的误判\n- 补充过期场景的单元测试覆盖',
            user_context: '# 当前仓库信息\n仓库名：{repo_name}\n当前分支：{branch}\n\n# 已暂存的文件\n{file_list}\n\n# staged diff\n{staged_diff}\n\n# 任务\n基于以上信息生成一条完整的提交信息：第一行为标题，空一行后正文每行以 "- " 开头。只输出提交信息本身。'
          },
          en: {
            system_prompt: 'You are a Git commit message generator. Generate one commit message from the staged changes, following these rules strictly:\n\n1. The first line is the title in Conventional Commits format: type(scope): summary\n   - Allowed types only: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert\n   - scope is lowercase English naming the most central module of the change (e.g. readme, api, ui); omit it when unclear\n   - Summary starts with a verb, no longer than 50 characters, no trailing period\n2. Leave one blank line after the title, then a bulleted body:\n   - Every bullet MUST start with a hyphen followed by a space "- " — this format is mandatory\n   - Each bullet covers one logical change (what and why), not a per-file listing\n   - Keep key details (concrete parameters, thresholds, behavior changes) for future reference\n   - Aim for 3 to 8 bullets; for trivial changes the title alone is enough, skip the body\n3. Never use numbered lists, asterisks, or plain unprefixed lines; each bullet starts with "- " only\n4. Emit a footer only when necessary: BREAKING CHANGE for breaking changes, Closes #issue when related\n5. Write in English, unless the comments and docs of the codebase are clearly in another language\n6. Describe only changes that actually exist in the diff; never speculate or exaggerate; keep code identifiers and paths verbatim\n7. Output the commit message itself only: no explanations, no Markdown code fences, no extra blank lines\n\nOutput example (format reference only; content must come from the actual diff):\n\nfix(auth): refresh session when token expires\n\n- Clear local cache and redirect to login on refresh failure instead of silent retry\n- Raise token lead time from 30s to 60s to avoid clock-skew false negatives\n- Add unit test coverage for expiry scenarios',
            user_context: '# Repository info\nRepository: {repo_name}\nBranch: {branch}\n\n# Staged files\n{file_list}\n\n# Staged diff\n{staged_diff}\n\n# Task\nGenerate one complete commit message: title on the first line, then after a blank line a body where every line starts with "- ". Output the commit message only.'
          }
        },
        // v2：要点列表版（无格式示例）
        {
          zh: {
            system_prompt: '你是一个 Git 提交信息生成器，请根据已暂存的变更生成一条提交信息，严格遵循以下规则：\n\n1. 标题行使用 Conventional Commits 格式：type(scope): 摘要\n   - type 限定为：feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert\n   - scope 用小写英文表示本次变更最核心的模块（如 readme、api、ui），无法确定时省略\n   - 摘要以动词开头，不超过 50 字，结尾不加句号\n2. 标题后空一行，正文用要点列表描述具体变更：\n   - 每条以 "- " 开头，对应一个逻辑变更，说明改了什么、为什么改，不要逐文件罗列\n   - 保留关键细节（具体参数、阈值、行为变化等），便于日后追溯\n   - 建议 3~8 条；变更极简单时可只保留标题行，不写正文\n3. footer 仅在必要时输出：不兼容变更标注 BREAKING CHANGE，关联议题用 Closes #编号\n4. 使用中文书写，除非代码库的注释与文档明显是英文\n5. 只描述 diff 中真实存在的变更，不要推测或夸大；代码标识符与路径保持原文\n6. 直接输出提交信息本身：不要解释、不要 Markdown 代码围栏、不要多余空行',
            user_context: '# 当前仓库信息\n仓库名：{repo_name}\n当前分支：{branch}\n\n# 已暂存的文件\n{file_list}\n\n# staged diff\n{staged_diff}\n\n# 任务\n基于以上信息生成一条完整的提交信息（标题 + 正文，footer 可选），只输出提交信息本身。'
          },
          en: {
            system_prompt: 'You are a Git commit message generator. Generate one commit message from the staged changes, following these rules strictly:\n\n1. Title line in Conventional Commits format: type(scope): summary\n   - Allowed types only: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert\n   - scope is lowercase English naming the most central module of the change (e.g. readme, api, ui); omit it when unclear\n   - Summary starts with a verb, no longer than 50 characters, no trailing period\n2. Leave one blank line after the title, then describe the changes as bullet points:\n   - Each line starts with "- " and covers one logical change (what and why), not a per-file listing\n   - Keep key details (concrete parameters, thresholds, behavior changes) for future reference\n   - Aim for 3 to 8 bullets; for trivial changes the title alone is enough, skip the body\n3. Emit a footer only when necessary: BREAKING CHANGE for breaking changes, Closes #issue when related\n4. Write in English, unless the comments and docs of the codebase are clearly in another language\n5. Describe only changes that actually exist in the diff; never speculate or exaggerate; keep code identifiers and paths verbatim\n6. Output the commit message itself only: no explanations, no Markdown code fences, no extra blank lines',
            user_context: '# Repository info\nRepository: {repo_name}\nBranch: {branch}\n\n# Staged files\n{file_list}\n\n# Staged diff\n{staged_diff}\n\n# Task\nGenerate one complete commit message (title + body, optional footer) from the information above. Output the commit message only.'
          }
        },
        // v1：初始版
        {
          zh: {
            system_prompt: '你是一个 Git Commit Message 生成助手，请严格遵循以下规则：\n\n1. 使用 Conventional Commits 规范\n2. 输出格式：\n   <type>(<scope>): <subject>\n\n   <body>\n\n   <footer>\n3. 只允许指定的 type：\n   feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert\n4. subject：\n   - 动词开头\n   - 不超过 50 字\n   - 不加句号\n5. body：\n   - 说明"为什么改"和"改了什么"\n   - 每行 ≤ 72 字\n6. 使用中文（除非代码库本身是英文）\n7. 不要生成多余解释，只输出 commit message\n8. 若变更涉及多个模块，优先选择最核心的 scope',
            user_context: '# 当前仓库信息\n仓库名：{repo_name}\n当前分支：{branch}\n变更文件列表：\n{file_list}\n\n# 当前 staged diff\n{staged_diff}\n\n# 请基于以上信息生成一条符合规则的 commit message。'
          },
          en: {
            system_prompt: 'You are a Git commit message generator. Follow these rules strictly:\n\n1. Use the Conventional Commits specification\n2. Output format:\n   <type>(<scope>): <subject>\n\n   <body>\n\n   <footer>\n3. Allowed types only:\n   feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert\n4. subject:\n   - Start with a verb\n   - No longer than 50 characters\n   - No trailing period\n5. body:\n   - Explain "why it changed" and "what changed"\n   - Wrap lines at 72 characters\n6. Write in English (unless the codebase itself uses another language)\n7. Output only the commit message, no extra explanation\n8. If the change spans multiple modules, pick the most central scope',
            user_context: '# Repository info\nRepository: {repo_name}\nBranch: {branch}\nChanged files:\n{file_list}\n\n# Staged diff\n{staged_diff}\n\n# Generate a commit message that follows the rules above.'
          }
        }
      ]

      // ============ 协议与路径工具 ============
      function sanitizeName(name) { return String(name || 'repo').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80) }

      // 路径键规范化：盘符大小写与 '/' / '\\' 变体对齐，去尾部分隔符。
      // 扫描缓存键与 git-repos.json 注册表键共用——同一路径必须得到同一键。
      // POSIX 上反斜杠是合法文件名字符，仅对盘符开头的路径做斜杠归一。
      function normPathKey(p) {
        let s = String(p || '').trim().replace(/[\\/]+$/, '')
        if (/^[A-Za-z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1).replace(/\//g, '\\')
        return s
      }

      // FNV-1a 32 位哈希（8 位十六进制）：仓库专属规则文件名的路径区分后缀。
      // 确定性生成、不依赖任何注册表——仓库重新出现在同一路径时规则自动恢复生效。
      function pathHash8(p) {
        let h = 0x811c9dc5
        const s = String(p)
        for (let i = 0; i < s.length; i++) {
          h ^= s.charCodeAt(i)
          h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0
        }
        return ('0000000' + h.toString(16)).slice(-8)
      }
      // 内部统一返回扁平结构 {ok:true, ...业务字段} / {ok:false, error:<string>}。
      // RPC 出口（registerRpc 的通道包装）统一转成协议信封 {ok:true,value} / {ok:false,error:{code,...}}——
      // dsh-client-connection 的 client 端 zod 会 strip 非标准字段，业务数据必须放 value。
      function ok(data) { return Object.assign({ ok: true }, data === undefined ? {} : data) }
      function fail(error) { return { ok: false, error: String(error) } }
      function toEnvelope(r) {
        if (r && r.ok) {
          const value = {}
          for (const k of Object.keys(r)) if (k !== 'ok') value[k] = r[k]
          return { ok: true, value }
        }
        // 失败信封里也要能带业务文本（push 失败时 opPush 塞进来的 git 原文，见 opPush 的
        // out.detail）。dsh-client-connection 的 rpcErrorSchema.details 是
        // record(string, unknown)——两端都按此形状**原样保留**（实测 lib/client.js 的
        // 服务端响应解析器逐字构造 { code, message, details: error.details }）。
        // ⚠ details.issues 是协议自身的校验错误位，保留；detail/reason/command 才是我们的业务字段。
        const details = { issues: [] }
        if (r && typeof r.detail === 'string' && r.detail) details.detail = r.detail
        // reason/command：无上游失败的结构化判据与 Host 定稿的建议命令（见 opPush），
        // 让 Client 不必去匹配文案、也不必自己拼 remote。
        if (r && typeof r.reason === 'string' && r.reason) details.reason = r.reason
        if (r && typeof r.command === 'string' && r.command) details.command = r.command
        return { ok: false, error: { code: 'bad-request', message: String((r && r.error) || 'error'), details } }
      }

      // 路径拼接：按 base 自身形态选分隔符——POSIX 上反斜杠只是普通文件名字符，
      // 不能像 Windows 那样拼 '\\'（node:path 在 win32 上 '/' 与 '\\' 均可接受）。
      function joinPath(base, ...parts) {
        const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
        let out = base.replace(/[\\/]+$/, '')
        for (const p of parts) out += sep + String(p)
        return out
      }

      // ============ 国际化：跟随面板语言（Client 通过 setLocale RPC 通知） ============
      let currentLocale = 'zh'
      const HTEXTS = {
        zh: {
          errNoRoot: '无法确定 workspace 根目录',
          errBadDir: '无法解析目录: {p}', errNotDir: '不是有效目录: {p}',
          errRepoMissing: '仓库不存在，请重新扫描',
          errNoPath: '缺少 path',
          errNoFilesStage: '缺少要暂存的文件', errNotChanged: '文件不在变更集中: {f}',
          errAdd: 'git add 失败: {e}',
          errNoFilesUnstage: '缺少要取消暂存的文件', errNotStaged: '文件未暂存: {f}',
          errUnstage: '取消暂存失败: {e}',
          errNoFilesDiscard: '缺少要放弃的文件', errDiscard: '放弃更改失败: {e}', discardedN: '已放弃 {n} 个文件的更改',
          errNothingStaged: '没有已暂存的文件，请先点击文件右侧的 + 暂存',
          errCommit: 'git commit 失败: {e}', errNoMessage: '提交信息不能为空',
          errPush: 'push 失败（提交已保留）: {e}', errPushNoUpstream: '[push-no-upstream] 当前分支没有上游分支（upstream），直接推送不会成功：先在终端执行一次 git push -u {r} {b} 建立跟踪，之后再回到面板推送。', errFetch: 'fetch 失败: {e}', errMerge: 'merge 失败（fetch 已完成）: {e}',
          errMergeConflict: '合并冲突：{n} 个文件未解决。解决后点该文件行的 ＋ 标记为已解决，或用「中止合并」放弃本次合并',
          errMergePending: '已有未完成的合并（MERGE_HEAD 存在）：请先解决冲突并提交，或使用「中止合并」放弃本次合并',
          errNoMergeInProgress: '当前没有进行中的合并，无需中止',
          errMergeAbort: '中止合并失败: {e}', mergeAborted: '已中止合并，工作区已恢复到合并前状态',
          errMergeCommit: '提交合并失败: {e}', mergeCommitted: '已提交本次合并，合并完成',
          errNoMergeToCommit: '当前没有进行中的合并，无需完成合并',
          errOtherOpInProgress: '当前进行的是 {op}，不是合并；{op} 的收尾出口不在面板里，请回终端执行 git {op} --continue（或 git {op} --abort）',
          mergeCommittedDirty: '已提交本次合并；工作区还有 {n} 个未暂存文件未包含在本次提交里',
          errCommitConflict: '还有 {n} 个文件未解决：解决后点该文件行的 ＋ 标记为已解决，再提交',
          errBadBranch: '非法分支名', errSwitch: '切换分支失败: {e}',
          errStash: 'stash 失败: {e}', errStashPop: 'stash pop 失败: {e}',
          errReset: 'reset 失败: {e}', errResetMoved: 'HEAD 已不在该提交上（当前 {cur}，期望 {want}），已取消撤销以免动到别的提交', errResetNoParent: '没有上一个提交可以回退（这是仓库的第一个提交）', errClean: 'clean 失败: {e}',
          errDiff: 'diff 失败: {e}', noDiff: '（无差异）', fullTruncated: '……（文件过大，全文视图已截断）',
          errBadPath: '非法路径', imgNotImage: '不是可预览的图片',
          errStatus: '读取状态失败: {e}',
          errNoLlm: '未找到可用的 LLM provider/model', errEmptyGen: '模型未产出内容', errGenAborted: '生成被终止: {m}',
          errGenTruncated: '生成被截断（token 额度不足），请重试',
          errGenMissing: '生成任务不存在或已过期，请重试',
          // 准备（读 staged diff）阶段被用户终止。前面加固定标记 gen-stopped：
          // Client 靠它把「主动终止」与「真失败」分开，绝不能弹成生成失败。
          errGenStopped: '[gen-stopped] 已终止生成',
          errGenModelInvalid: '模型配置无效（缺少 provider 或 model）', errNoRulesHome: '无法定位规则/配置目录',
          errTimeout: '进程执行超时（{ms}ms）: {c}', noCommits: '无提交', errGenerateNoFiles: '参数无效：files 应为文件路径数组（暂存区为空时传空数组 = 按全部未暂存改动生成）',
          errGenerateNoChanges: '没有可生成的变更：暂存区与未暂存改动均为空', genNoStagedNote: '（暂存区为空，以下为工作区全部未暂存的改动，含未跟踪的新文件内容）',
          errBinary: '无法读取文件内容（可能为二进制）', conflictNoContent: '冲突文件在工作区不存在（删除类冲突或二进制文件）',
          errNoYaml: '缺少 yaml', errRules: '规则校验失败: {e}', errNoSys: '缺少 system_prompt 字段', errNoUser: '缺少 user_context 字段',
          errRulesWrite: '写入失败: {p}',
          rulesSaved: '规则已保存到 {p}', rulesReset: '已重置为默认规则',
          rulesResetRepo: '已删除仓库专属规则，回退到全局规则',
          rulesScopeGlobal: '已切换为使用全局规则', rulesScopeRepo: '已切换为使用仓库专属规则',
          copied: '已复制到剪贴板', errCopy: '复制失败: {e}', errCopyEmpty: '没有可复制的内容', errCopyTooLong: '内容过长，无法复制',
          errBranches: '读取分支失败: {e}', errNoBranchName: '缺少分支名',
          errStashList: '读取 stash 失败: {e}', errBadHash: '非法 hash', errBadRef: '非法 stash 引用',
          errCommitDetail: '读取提交失败: {e}', errLog: '读取历史失败: {e}', errCommitFiles: '读取提交文件失败: {e}',
          dirLabel: '目录: {p}', truncated: '…（条目过多，已截断）',
          stagedN: '已暂存 {n} 个文件', unstagedN: '已取消暂存 {n} 个文件',
          committedN: '已提交 {n} 个文件', pushed: '推送成功',
          pulled: 'Pull 完成（fetch + merge）',
          fetched: '已 fetch（当前分支无上游，跳过 merge）',
          switchedCreate: '已创建并切换到 {b}', switched: '已切换到 {b}',
          stashed: '已 stash', stashPopped: 'stash pop 完成',
          resetDone: 'reset --{m} HEAD~1 完成', cleaned: '已清理未跟踪文件'
        },
        en: {
          errNoRoot: 'Cannot determine workspace root directory',
          errBadDir: 'Cannot resolve directory: {p}', errNotDir: 'Not a valid directory: {p}',
          errRepoMissing: 'Repository not found, please rescan',
          errNoPath: 'Missing path',
          errNoFilesStage: 'No files to stage', errNotChanged: 'File is not in the changeset: {f}',
          errAdd: 'git add failed: {e}',
          errNoFilesUnstage: 'No files to unstage', errNotStaged: 'File is not staged: {f}',
          errUnstage: 'Unstage failed: {e}',
          errNoFilesDiscard: 'No files to discard', errDiscard: 'Discard failed: {e}', discardedN: 'Discarded {n} file(s)',
          errNothingStaged: 'No staged files; stage files first with the + on the right',
          errCommit: 'git commit failed: {e}', errNoMessage: 'Commit message cannot be empty',
          errPush: 'push failed (commits kept): {e}', errPushNoUpstream: '[push-no-upstream] The current branch has no upstream, so a plain push cannot succeed: run git push -u {r} {b} once in a terminal to set it up, then push from the panel again.', errFetch: 'fetch failed: {e}', errMerge: 'merge failed (fetch already done): {e}',
          errMergeConflict: 'Merge conflict: {n} unresolved file(s). Resolve them and press + on the row to mark as resolved, or use "Abort Merge" to discard this merge',
          errMergePending: 'A merge is already in progress (MERGE_HEAD exists): resolve and commit it first, or use "Abort Merge"',
          errNoMergeInProgress: 'No merge in progress to abort',
          errMergeAbort: 'Abort merge failed: {e}', mergeAborted: 'Merge aborted; worktree restored to the pre-merge state',
          errMergeCommit: 'Failed to commit the merge: {e}', mergeCommitted: 'Merge committed',
          errNoMergeToCommit: 'No merge in progress to complete',
          errOtherOpInProgress: 'A {op} is in progress, not a merge; its finishing steps are not in the panel — run git {op} --continue (or git {op} --abort) in a terminal',
          mergeCommittedDirty: 'Merge committed; {n} unstaged file(s) in the worktree were not included in this commit',
          errCommitConflict: '{n} file(s) are still unresolved: resolve them and press + on the row before committing',
          errBadBranch: 'Invalid branch name', errSwitch: 'Failed to switch branch: {e}',
          errStash: 'stash failed: {e}', errStashPop: 'stash pop failed: {e}',
          errReset: 'reset failed: {e}', errResetMoved: 'HEAD is no longer at that commit (now {cur}, expected {want}); the undo was cancelled so a different commit is not touched', errResetNoParent: 'There is no previous commit to go back to (this is the repository\u2019s first commit)', errClean: 'clean failed: {e}',
          errDiff: 'diff failed: {e}', noDiff: '(no differences)', fullTruncated: '...(file too large, full view truncated)',
          errBadPath: 'Invalid path', imgNotImage: 'Not a previewable image',
          errStatus: 'Failed to read status: {e}',
          errNoLlm: 'No LLM provider/model available', errEmptyGen: 'Model produced no output', errGenAborted: 'Generation aborted: {m}',
          errGenTruncated: 'Generation truncated (token budget exhausted), please retry',
          errGenMissing: 'Generation task not found or expired, please retry',
          // Marker prefix gen-stopped: lets the client tell a user abort apart from a real failure.
          errGenStopped: '[gen-stopped] generation stopped',
          errGenModelInvalid: 'Invalid model configuration (missing provider or model)', errNoRulesHome: 'Cannot locate rules/config directory',
          errTimeout: 'Process execution timed out ({ms}ms): {c}', noCommits: 'no commits', errGenerateNoFiles: 'Invalid argument: files must be an array of paths (an empty array means generate from all unstaged changes)',
          errGenerateNoChanges: 'Nothing to generate from: no staged or unstaged changes', genNoStagedNote: '(nothing staged; below are all unstaged worktree changes, including untracked new files)',
          errBinary: 'Cannot read file content (may be binary)', conflictNoContent: 'Conflict file is absent from the worktree (delete/delete conflict or binary file)',
          errNoYaml: 'Missing yaml', errRules: 'Rules validation failed: {e}', errNoSys: 'Missing system_prompt field', errNoUser: 'Missing user_context field',
          errRulesWrite: 'Write failed: {p}',
          rulesSaved: 'Rules saved to {p}', rulesReset: 'Reset to default rules',
          rulesResetRepo: 'Repo-specific rules removed; falling back to global rules',
          rulesScopeGlobal: 'Switched to global rules', rulesScopeRepo: 'Switched to repo-specific rules',
          copied: 'Copied to clipboard', errCopy: 'Copy failed: {e}', errCopyEmpty: 'Nothing to copy', errCopyTooLong: 'Content too long to copy',
          errBranches: 'Failed to read branches: {e}', errNoBranchName: 'Missing branch name',
          errStashList: 'Failed to read stash: {e}', errBadHash: 'Invalid hash', errBadRef: 'Invalid stash ref',
          errCommitDetail: 'Failed to read commit: {e}', errLog: 'Failed to read history: {e}', errCommitFiles: 'Failed to read commit files: {e}',
          dirLabel: 'Directory: {p}', truncated: '…(too many entries, truncated)',
          stagedN: 'Staged {n} file(s)', unstagedN: 'Unstaged {n} file(s)',
          committedN: 'Committed {n} file(s)', pushed: 'Push succeeded',
          pulled: 'Pull complete (fetch + merge)',
          fetched: 'Fetched (no upstream for current branch, merge skipped)',
          switchedCreate: 'Created and switched to {b}', switched: 'Switched to {b}',
          stashed: 'Changes stashed', stashPopped: 'stash pop complete',
          resetDone: 'reset --{m} HEAD~1 complete', cleaned: 'Untracked files cleaned'
        }
      }
      function tr(key) {
        const t = HTEXTS[currentLocale] || HTEXTS.zh
        return t[key] !== undefined ? t[key] : (HTEXTS.zh[key] !== undefined ? HTEXTS.zh[key] : key)
      }
      function fmt(template, params) {
        let s = template
        for (const k of Object.keys(params || {})) s = s.split('{' + k + '}').join(String(params[k]))
        return s
      }

      // 当前语言的内置默认规则（语言经 setLocale RPC 与 Client 同步）
      function builtinRules() {
        return DEFAULT_RULES[currentLocale] || DEFAULT_RULES.zh
      }

      // ============ 进程执行（git 执行层） ============
      // 所有命令参数数组化；stdin 'ignore' + GIT_TERMINAL_PROMPT=0 防止交互挂起；
      // 输出 collect 模式（有界内存 + spill 文件），超时后树级 terminate。
      function spawnRaw(argv, cwd, opts) {
        return new Promise((resolve, reject) => {
          opts = opts || {}
          let settled = false
          let handle = null
          let disposeTimer = null
          const finish = (v) => { if (!settled) { settled = true; if (disposeTimer) disposeTimer(); resolve(v) } }
          const failP = (e) => { if (!settled) { settled = true; if (disposeTimer) disposeTimer(); if (handle) { try { handle.terminate() } catch (err) {} } reject(e) } }
          try {
            const maxBytes = opts.maxBytes || 4 * 1024 * 1024
            handle = subprocess.spawn({
              argv,
              cwd,
              // opts.env 由调用方覆盖（gitRun 传 GIT_TERMINAL_PROMPT / GIT_OPTIONAL_LOCKS）；
              // 不传时保持「防交互挂起」这一条基线
              env: opts.env || { GIT_TERMINAL_PROMPT: '0' },
              stdio: {
                stdin: opts.stdinData ? { data: opts.stdinData } : 'ignore',
                stdout: { maxBytes, spill: { maxBytes: 64 * 1024 * 1024 } },
                stderr: { maxBytes: 128 * 1024 }
              },
              graceMs: 10000
            })
          } catch (e) { failP(e); return }
          if (timer) disposeTimer = timer.timeout(() => failP(new Error(fmt(tr('errTimeout'), { ms: opts.timeoutMs || 90000, c: argv.join(' ').slice(0, 120) }))), opts.timeoutMs || 90000)
          handle.done.then(async (outcome) => {
            try {
              const out = handle.collected.stdout ? handle.collected.stdout.readFrom(0) : { text: '' }
              const err = handle.collected.stderr ? handle.collected.stderr.readFrom(0) : { text: '' }
              let text = out.text || ''
              if (out.lossy && out.spillPath) {
                try {
                  const target = await fs.resolve(out.spillPath)
                  text = await fs.readText(target)
                } catch (e) { /* 保留截断尾部 */ }
              }
              finish({ code: outcome.exitCode, signal: outcome.signal, text, errText: err.text || '', truncated: !!out.lossy })
            } catch (e) { failP(e) }
          }, failP)
        })
      }

      // ============ git 锁竞争重试（index.lock / HEAD.lock） ============
      // ⚠ 本段逻辑与 src/gitRetry.js 逐字一致：那边是**参照实现**，只供脚本单独跑测试
      // （scripts/test-git-lock-retry.mjs 会做同步断言）。这里不能改成 import——host.js
      // 刻意保持零 import：文件态 npm 包把它原样复制出去单独装载，动态 Cordis 包则把它的
      // 函数体拼进 code.host，两种形态下 import 都要断。改这里就同步改那边。
      //
      // 为什么值得加：`git commit` 抢不到 index.lock 时直接 exit 128 失败，而竞争**天然是
      // 瞬时的**——抢锁的对方（我们自己只读的 `git status` 刷新 index、别的编辑器、杀毒
      // 软件、上一个被终止的 git 进程尚未释放句柄）通常几十到几百毫秒就放手。实测本仓库
      // 面板：07:25:22 第一次「提交并推送」报 index.lock 失败、07:26:02 原样重试即成功
      // （审计日志 fail:git.commit → ok:git.commit，中间没有任何 git 写操作）。用户不该为
      // 这种瞬时竞争手动重试，也不该看到让人误以为「有 crashed 进程要手动删锁」的原文。
      //
      // 判据三条同时成立（宁漏勿误）：exit 128（git 的 fatal）+ 文案含锁文件名 +
      // 文案含 "File exists"——同位置的 "Unable to create …" 在权限不足/磁盘满时也会出现，
      // 那两种重试一万次也没用，必须排除。锁在原文里是整条正斜杠路径
      //（'D:/a/b/.git/index.lock'），所以只认文件名，不认 ".git/index.lock"。
      const LOCK_MARKERS = ['index.lock', 'HEAD.lock']
      const LOCK_RETRY_DELAYS_MS = [180, 500] // 两次重试，累计 680ms
      function isLockContention(exitCode, stderrText, stdoutText) {
        if (exitCode !== 128) return false
        const text = String(stderrText || '') + '\n' + String(stdoutText || '')
        if (text.indexOf('File exists') < 0) return false
        for (const marker of LOCK_MARKERS) if (text.indexOf(marker) >= 0) return true
        return false
      }

      function gitRun(repoPath, args, opts) {
        // 环境：GIT_TERMINAL_PROMPT=0 防交互挂起；readOnly 的命令（git status 等）再加
        // GIT_OPTIONAL_LOCKS=0 —— 只读命令默认会「顺手刷新并写回 index」，那就得抢
        // index.lock，正是与面板自己的提交互撞的来源（面板每 4s 自动轮询一次 status）。
        // 关掉它只是不写回这个纯优化产物，输出完全一样，却把面板内部这一路竞争直接消掉。
        const env = { GIT_TERMINAL_PROMPT: '0' }
        if (opts.readOnly) env.GIT_OPTIONAL_LOCKS = '0'
        const argv = ['git', '-c', 'core.quotepath=false', '-c', 'color.ui=false', '-c', 'core.pager=cat'].concat(args)
        // 锁竞争重试（见上）。重试之间的等待必须**不阻塞事件循环**：本进程同时跑着
        // RPC、仓库轮询、LLM 流式生成，而且持锁的对方完全可能就是同进程派出去的另一条
        // git（面板的只读 status / diff）。曾经用 Atomics.wait 做同步等待，结果把整个
        // 宿主事件循环冻住 680ms——同进程的定时器全被推迟，锁的释放反而被自己的等待
        // 拖后（端到端测试里锁持有者到 1059ms 才被调度，而重试在 1007ms 就放弃了）。
        const delays = LOCK_RETRY_DELAYS_MS
        const sleepFor = (ms) => {
          if (timer && typeof timer.timeout === 'function') {
            return new Promise((resolve) => {
              try { timer.timeout(resolve, ms) } catch (e) { resolve() }
            })
          }
          // 动态包沙箱下 timer 缺失：退化成"不等待的立即重试"（重试本身仍有价值，
          // 只是少了那几十毫秒的让位窗口），绝不在这里同步阻塞。
          return Promise.resolve()
        }
        const attempt = async (i) => {
          const r = await spawnRaw(argv, repoPath, { stdinData: opts.stdinData, maxBytes: opts.maxBytes, timeoutMs: opts.timeoutMs, env })
          if (i < delays.length && isLockContention(r.code, r.errText, r.text)) {
            await sleepFor(delays[i])
            return attempt(i + 1)
          }
          return r
        }
        return attempt(0)
      }

      // stdout 原始字节收集（pipe 模式）：cat-file blob 输出的图片字节不能经
      // collect 模式（readFrom 只产 UTF-8 文本，二进制必损坏），改用 pipe 模式
      // 直接消费原始 Readable。聚满 maxBytes 即视为超限异常，终止进程树。
      // 返回 { code, signal, bytes, errText }；文件态运行于完整 Node 环境，
      // 动态包沙箱若不提供流对象/Buffer 则由调用方捕获降级。
      function spawnRawBytes(argv, cwd, opts) {
        return new Promise((resolve, reject) => {
          opts = opts || {}
          let settled = false
          let handle = null
          let disposeTimer = null
          const finish = (v) => { if (!settled) { settled = true; if (disposeTimer) disposeTimer(); resolve(v) } }
          const failP = (e) => { if (!settled) { settled = true; if (disposeTimer) disposeTimer(); if (handle) { try { handle.terminate() } catch (err) {} } reject(e) } }
          try {
            handle = subprocess.spawn({
              argv,
              cwd,
              env: { GIT_TERMINAL_PROMPT: '0' },
              stdio: {
                stdin: 'ignore',
                stdout: 'pipe',
                stderr: { maxBytes: 128 * 1024 }
              },
              graceMs: 10000
            })
          } catch (e) { failP(e); return }
          if (timer) disposeTimer = timer.timeout(() => failP(new Error(fmt(tr('errTimeout'), { ms: opts.timeoutMs || 90000, c: argv.join(' ').slice(0, 120) }))), opts.timeoutMs || 90000)
          try {
            const stdout = handle.stdout
            if (!stdout || typeof stdout.on !== 'function') { failP(new Error('subprocess pipe mode unavailable')); return }
            const chunks = []
            let total = 0
            const cap = opts.maxBytes || 16 * 1024 * 1024
            stdout.on('data', (c) => {
              total += c.length
              if (total > cap) { failP(new Error('binary output exceeds cap')); return }
              chunks.push(c)
            })
            stdout.on('error', failP)
            handle.done.then((outcome) => {
              try {
                const err = handle.collected.stderr ? handle.collected.stderr.readFrom(0) : { text: '' }
                finish({ code: outcome.exitCode, signal: outcome.signal, bytes: concatChunks(chunks, total), errText: err.text || '' })
              } catch (e) { failP(e) }
            }, failP)
          } catch (e) { failP(e) }
        })
      }

      // 批量文件参数统一走 --pathspec-from-file=-（NUL 分隔 + stdin），
      // 规避 Windows ~32K 命令行长度上限（与 commit message 走 stdin 同一思路）；
      // 需要 git ≥ 2.26。⚠ 例外：git clean 至今（含 2.51）不支持该选项
      // （add/reset/restore/rm/checkout/commit/stash 支持，clean 不支持），
      // 放弃未跟踪文件的批量删除走 chunkPathspecs 的普通 argv 分片（见 opDiscard）。
      // ⚠ git 选项名来自 NUL 字符（ASCII 0），结尾没有 "l"——拼成 null 结尾会被
      // git 报 unknown option、批量操作全部失败。该字符串全文件仅下面常量一处拼写，
      // 使用点一律引用 OPT_PATHSPEC_FILE_NUL，勿内联重写、勿“顺手纠正”；
      // scripts/build.mjs 有构建期守卫，检出错误拼写会直接构建失败。
      const OPT_PATHSPEC_FILE_NUL = '--pathspec-file-nul'
      function gitRunFiles(repoPath, args, files, opts) {
        opts = Object.assign({}, opts, { stdinData: files.join('\u0000') })
        return gitRun(repoPath, args.concat(['--pathspec-from-file=-', OPT_PATHSPEC_FILE_NUL]), opts)
      }

      // git clean 不支持 --pathspec-from-file，只能走普通 argv pathspec（-- 分隔）；
      // 按累计长度 + 条数分片，规避 Windows ~32K 命令行上限与超长 argv 风险。
      const ARGV_PATHSPEC_BYTES = 16000
      const ARGV_PATHSPEC_COUNT = 500
      function chunkPathspecs(files) {
        const chunks = []
        let cur = []
        let len = 0
        for (const f of files) {
          const s = String(f)
          const cost = s.length + 1
          if (cur.length > 0 && (len + cost > ARGV_PATHSPEC_BYTES || cur.length >= ARGV_PATHSPEC_COUNT)) {
            chunks.push(cur)
            cur = []
            len = 0
          }
          cur.push(s)
          len += cost
        }
        if (cur.length > 0) chunks.push(cur)
        return chunks
      }

      // commit 的 message 已占 stdin，部分提交的 pathspec 改落 .git 下临时文件
      //（仓库工作区内，fs 写权限可覆盖）；文件名带唯一后缀，防同仓库并发部分提交
      // 互相覆盖，用完即删；worktree 的 .git 是文件时会失败，回退 argv
      async function writePathspecFile(repo, files) {
        try {
          const p = joinPath(repo.path, '.git', 'git-panel-pathspec-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8))
          await fsWriteText(p, files.join('\u0000'))
          return p
        } catch (e) { return null }
      }

      // ============ 路径 / 审计 ============
      async function dshHome() {
        if (homePromise) return homePromise
        homePromise = (async () => {
          if (settings && typeof settings.prepareDocument === 'function') {
            try {
              const doc = await settings.prepareDocument()
              if (typeof doc === 'string' && doc.length > 0) {
                const i = Math.max(doc.lastIndexOf('\\'), doc.lastIndexOf('/'))
                if (i > 0) return doc.slice(0, i)
              }
            } catch (e) { console.error('[git-panel] prepareDocument 失败', e) }
          }
          // POSIX 兜底：环境变量直取 home（cmd.exe 探测仅适用于 Windows）
          const envHome = process.env.USERPROFILE || process.env.HOME
          if (envHome) return joinPath(envHome, '.dsh')
          try {
            const r = await spawnRaw(['cmd.exe', '/d', '/s', '/c', 'echo %USERPROFILE%'], '.', { timeoutMs: 10000 })
            const line = (r.text || '').split(/\r?\n/)[0].trim()
            if (line && !/%/.test(line)) return joinPath(line, '.dsh')
          } catch (e) { console.error('[git-panel] home 探测失败', e) }
          return null
        })()
        return homePromise
      }

      // 规则目录：**本 profile 自己的目录**是权威（与 scan-cache / git-repos / logs 同一处，
      // 见 docs/architecture.md 的「双环境适配」表：数据目录 = <profile>/git-panel/）。
      // 桌面版走 settings.prepareDocument() → %USERPROFILE%\.dsh\profiles\<profile>\git-panel；
      // `dsh web` 没有 settings 服务 → %USERPROFILE%\.dsh\git-panel（与 profile 化之前一致）。
      //
      // ⚠ 共享目录只按**逐文件**方式参与解析（rulePathCandidates），**不按「哪个目录里有文件」
      // 选权威目录**：目录列举（fs.listDir）在某些部署/沙箱下会失败，一旦用它做前置判据，
      // 老规则的回退读取会整条失效（本文件的测试场景 8 就是钉这个的）。
      async function rulesDir() {
        return await profileRulesDir()
      }

      async function profileRulesDir() {
        const home = await dshHome()
        if (home) return joinPath(home, 'git-panel', 'rules')
        const root = (sandboxPolicy && sandboxPolicy.workspaceRoot) || '.'
        return joinPath(root, '.git-panel', 'rules')
      }

      // profile 化之前 dshHome() 一直解析到这里，老用户的规则文件全躺在这个共享目录里
      //（9/27 加入桌面版支持时没有搬运动作，于是老规则被 profile 目录的自建默认挡在外面）。
      // 仅作**读取回退与一次性导入来源**，永不在此目录里写新文件。
      function sharedRulesDir() {
        const envHome = process.env.USERPROFILE || process.env.HOME
        return envHome ? joinPath(joinPath(envHome, '.dsh'), 'git-panel', 'rules') : null
      }

      function baseNameOf(p) {
        const s = String(p)
        const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'))
        return i >= 0 ? s.slice(i + 1) : s
      }

      // 逻辑文件名的两个候选物理路径：本 profile 目录优先，其次共享目录（同一路径时只有一个）。
      // 只看单个文件在不在（fsReadText），不依赖目录列举。
      async function rulePathCandidates(logicalPath) {
        const primary = await rulesDir()
        const shared = sharedRulesDir()
        if (!shared || shared === primary) return [logicalPath]
        return [logicalPath, joinPath(shared, baseNameOf(logicalPath))]
      }

      function normRuleText(s) { return String(s || '').replace(/\r\n/g, '\n').trim() }

      // 当前生效的全局默认规则原文（两个候选目录按顺序找）。用于判定「仓库专属文件只是
      // 全局默认的副本」（切来源时 Host 会以当前生效规则为底自动建文件，那份拷贝不含
      // 任何用户信息，不该遮蔽另一目录里真正被定制过的那份）。
      async function globalDefaultText() {
        const logical = await rulesFilePath(null, 'global')
        for (const cand of await rulePathCandidates(logical)) {
          const txt = await fsReadText(cand)
          if (txt !== null) return txt
        }
        return null
      }

      // 仓库专属规则的候选顺序：两个目录都有同名文件，且本 profile 那份与全局默认逐字
      // 相同、共享那份不同 → 本 profile 那份只是自动生成的副本，让位给共享那份。
      // 注意：另一份必须真的存在且不同，否则维持原顺序——不能让「还没有仓库专属文件」
      // 变成本 profile 的全局默认替代品。
      async function orderRepoRuleCandidates(logicalPath) {
        const cands = await rulePathCandidates(logicalPath)
        if (cands.length < 2) return cands
        const a = await fsReadText(cands[0])
        const b = await fsReadText(cands[1])
        if (a === null || b === null) return cands
        const def = await globalDefaultText()
        if (def === null) return cands
        const nd = normRuleText(def)
        if (normRuleText(a) === nd && normRuleText(b) !== nd) return [cands[1], cands[0]]
        return cands
      }

      // 保存目标：与读取顺序一致（种子让位规则同样适用），保证「改哪份就写回哪份」，
      // 不在另一个目录里留下覆盖它的影子副本。
      async function resolveRuleSaveTarget(logicalPath) {
        for (const cand of await orderRepoRuleCandidates(logicalPath)) {
          if ((await fsReadText(cand)) !== null) return cand
        }
        return logicalPath
      }

      async function fsReadText(path) {
        try {
          const target = await fs.resolve(path)
          return await fs.readText(target)
        } catch (e) { return null }
      }

      async function fsWriteText(path, content) {
        const target = await fs.resolve(path)
        await fs.writeText(target, content)
      }

      // fs 服务带 workspace 写沙箱：面板 RPC 无会话上下文时按部署默认根判定，
      // $DSH_HOME（规则/审计/生成模型配置目录）等常用路径会被拒
      // （file access denied under workspace-write mode）。
      // 先用 fs 写（原子），失败回退 subprocess 直写（subprocess 无写围栏；
      // 参数 100% 数组化、脚本固定字面量，不拼接用户输入）。
      async function writeTextAnywhere(path, content) {
        try { await fsWriteText(path, content); return true } catch (e) { /* fall through */ }
        try {
          // content 经 stdin 传入（脚本固定字面量）：Windows argv ~32K 上限会截断
          // 大内容（审计日志/扫描缓存累计可超过），stdin 无长度限制
          const script = "const fs=require('fs');const p=require('path');let d='';process.stdin.setEncoding('utf8');process.stdin.on('data',(c)=>{d+=c});process.stdin.on('end',()=>{fs.mkdirSync(p.dirname(process.argv[1]),{recursive:true});fs.writeFileSync(process.argv[1],d);});"
          const r = await spawnRaw([process.execPath, '-e', script, path], '.', { stdinData: content, timeoutMs: 15000 })
          return r.code === 0
        } catch (e) { return false }
      }

      // fs 服务没有删除能力；与 writeTextAnywhere 同通道（脚本固定字面量，路径走 argv）。
      // force:true 下文件不存在也算成功——删除语义本来就是「确保不存在」。
      async function removeFileAnywhere(path) {
        try {
          const r = await spawnRaw([process.execPath, '-e', "require('fs').rmSync(process.argv[1],{force:true});", path], '.', { timeoutMs: 15000 })
          return r.code === 0
        } catch (e) { return false }
      }

      // 审计写入串行化：读全文件+回写是非原子操作，并发写操作（如 stage 与 commit 连续
      // 触发）同时写会互相覆盖丢行；用 promise 链排队，且失败不影响下一次写入。
      let auditChain = Promise.resolve()
      function audit(entry) {
        auditChain = auditChain.then(() => auditWrite(entry)).catch(() => {})
        return auditChain
      }
      let auditHomeWarned = false
      let auditWriteWarned = false
      async function auditWrite(entry) {
        try {
          const home = await dshHome()
          if (!home) {
            // 审计目录无法定位时告警一次（不刷屏），后续静默跳过
            if (!auditHomeWarned) { auditHomeWarned = true; console.error('[git-panel] 无法定位 $DSH_HOME，审计日志停用') }
            return
          }
          const now = new Date().toISOString()
          const day = now.slice(0, 10)
          const parts = []
          for (const key of Object.keys(entry)) parts.push(key + '=' + JSON.stringify(String(entry[key])))
          const line = '[' + now + '] ' + parts.join(' ')
          const path = joinPath(home, 'git-panel', 'logs', 'git-' + day + '.log')
          // 本地后端（dsh-fs-local）没有 appendText：走下方读改写；writeText 的原子
          // 落盘自带 mkdir(recursive)，缺失父目录会自动创建，无需显式建目录。
          if (typeof fs.appendText === 'function') {
            const target = await fs.resolve(path)
            try { await fs.appendText(target, line + '\n'); return } catch (e) { /* 回退读改写 */ }
          }
          const prev = (await fsReadText(path)) || ''
          if (!(await writeTextAnywhere(path, prev + line + '\n')) && !auditWriteWarned) {
            // 写盘失败告警一次（不刷屏），后续静默跳过
            auditWriteWarned = true
            console.error('[git-panel] 审计日志写盘失败: ' + path)
          }
        } catch (e) { console.error('[git-panel] audit 失败', e) }
      }

      // ============ YAML 迷你编解码（规则文件，schema 固定为两个块标量） ============
      function emitRulesYaml(rules) {
        const indent = (s) => String(s || '').split('\n').map((l) => (l === '' ? '' : '  ' + l)).join('\n')
        return 'system_prompt: |\n' + indent(rules.system_prompt) + '\n\nuser_context: |\n' + indent(rules.user_context) + '\n'
      }

      function parseRulesYaml(text) {
        const out = {}
        const lines = String(text || '').split(/\r?\n/)
        let i = 0
        while (i < lines.length) {
          const line = lines[i]
          const m = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s*(\|[+-]?|\>[+-]?))?\s*(.*)$/.exec(line)
          if (m && m[2] && m[2][0] === '|') {
            const key = m[1]
            const raw = []
            i++
            while (i < lines.length) {
              const l = lines[i]
              if (l.trim() === '') { raw.push(''); i++; continue }
              const mm = /^(\s*)/.exec(l)
              const ind = mm[1].length
              if (ind === 0 && /^[A-Za-z_][A-Za-z0-9_-]*:/.test(l)) break
              raw.push(l)
              i++
            }
            // YAML 块标量：以首条非空行的缩进为块缩进统一剥离，保留内容自身的层级缩进
            let blockInd = 0
            for (const l of raw) { if (l.trim() !== '') { blockInd = /^(\s*)/.exec(l)[1].length; break } }
            const block = raw.map((l) => (l.trim() === '' ? '' : l.slice(Math.min(blockInd, /^(\s*)/.exec(l)[1].length))))
            out[key] = block.join('\n').replace(/\n+$/, '')
          } else if (m) {
            out[m[1]] = m[3]
            i++
          } else { i++ }
        }
        return out
      }

      function validateRules(parsed) {
        if (!parsed || typeof parsed.system_prompt !== 'string' || !parsed.system_prompt.trim()) return tr('errNoSys')
        if (typeof parsed.user_context !== 'string' || !parsed.user_context.trim()) return tr('errNoUser')
        return null
      }

      // ============ 仓库注册表（$DSH_HOME/git-panel/git-repos.json） ============
      // 权威配置而非缓存：永不 TTL / LRU 逐出，扫描不触碰——仓库暂时消失（移动硬盘、
      // 重命名、扫描截断）时设置保留，路径恢复后自动再生效。只记录用户显式设置过的
      // 字段（当前仅 ruleScope）；无记录时按「规则文件是否存在」推断生效来源，与旧版
      // 行为一致。version 为格式版本号，供未来结构迁移分支用（与 scan-cache.json 同约定）。
      const repoRegistry = new Map() // normPathKey(repo.path) → { ruleScope?: 'global' | 'repo' }
      let repoRegistryLoadPromise = null
      let repoRegistryWriteChain = Promise.resolve()

      async function repoRegistryFilePath() {
        const home = await dshHome()
        return home ? joinPath(home, 'git-panel', 'git-repos.json') : null
      }

      function loadRepoRegistry() {
        if (repoRegistryLoadPromise) return repoRegistryLoadPromise
        repoRegistryLoadPromise = (async () => {
          const p = await repoRegistryFilePath()
          if (!p) return
          const raw = await fsReadText(p)
          if (!raw) return
          let data = null
          try { data = JSON.parse(raw) } catch (e) { return }
          const entries = data && data.repos && typeof data.repos === 'object' ? data.repos : {}
          for (const key of Object.keys(entries)) {
            const e = entries[key]
            if (!e || typeof e !== 'object') continue
            const rec = {}
            if (e.ruleScope === 'global' || e.ruleScope === 'repo') rec.ruleScope = e.ruleScope
            if (Object.keys(rec).length) repoRegistry.set(key, rec)
          }
        })().catch(() => {})
        return repoRegistryLoadPromise
      }

      // 与 scan-cache / audit 同一理由：读全文件+回写非原子，写盘串行化
      function scheduleRepoRegistrySave() {
        repoRegistryWriteChain = repoRegistryWriteChain.then(async () => {
          const p = await repoRegistryFilePath()
          if (!p) return
          const repos = {}
          for (const [key, rec] of repoRegistry) repos[key] = rec
          const okW = await writeTextAnywhere(p, JSON.stringify({ version: 1, repos }, null, 2) + '\n')
          if (!okW) console.error('[git-panel] 仓库注册表写盘失败: ' + p)
        }).catch(() => {})
        return repoRegistryWriteChain
      }

      async function getRuleScopePref(repo) {
        if (!repo || !repo.path) return null
        await loadRepoRegistry()
        const rec = repoRegistry.get(normPathKey(repo.path))
        return rec && rec.ruleScope ? rec.ruleScope : null
      }

      async function setRuleScopePref(repo, scope) {
        if (!repo || !repo.path) return
        await loadRepoRegistry()
        const key = normPathKey(repo.path)
        const rec = repoRegistry.get(key) || {}
        if (scope === 'global' || scope === 'repo') rec.ruleScope = scope
        else delete rec.ruleScope
        if (Object.keys(rec).length) repoRegistry.set(key, rec)
        else repoRegistry.delete(key)
        scheduleRepoRegistrySave()
      }

      // ============ 规则读写（每次实时读盘，不缓存） ============
      // 仓库专属文件名 {name}-{pathHash8}.yaml：同名仓库（不同路径）各持一份，
      // 也顺带避开保留名 default.yaml；无 path 的 repoName 兜底场景退回旧命名。
      // ⚠ 兜底命名必须与全局默认文件（default.yaml）**不同名**：无 path 的兜底对象
      //（resolveRulesRepo 的 { name:'default', path:null }，见 repoName 场景）一旦算出
      // default.yaml，readRepoRules 就会把全局默认当仓库专属规则读出来（本仓库出现过
      // 这个伪规则：effective.source 报 'repo' 而内容其实是全局默认）。
      async function rulesFilePath(repo, scope) {
        const dir = await rulesDir()
        if (scope !== 'repo') return joinPath(dir, 'default.yaml')
        const name = sanitizeName(repo && repo.name)
        const file = repo && repo.path ? name + '-' + pathHash8(normPathKey(repo.path)) + '.yaml' : name + '-repo.yaml'
        return joinPath(dir, file)
      }

      // 旧版仓库规则路径（纯名字命名，同名仓库互相覆盖——仅作读取回退，永不写入）
      async function legacyRulesFilePath(repo) {
        return joinPath(await rulesDir(), sanitizeName(repo && repo.name) + '.yaml')
      }

      // 读仓库专属规则原文：新哈希文件名优先，缺失时回退旧版纯名字文件；每个逻辑文件名
      // 都在「本 profile 目录 → 共享目录」两个候选里按顺序找（老规则文件躺在共享目录，
      // 见 sharedRulesDir 注释）。path 为实际读到的文件（编辑器据此显示「已加载」），
      // newPath 为逻辑保存名（供新文件创建与「保存到」提示使用）。
      async function readRepoRules(repo) {
        const newPath = await rulesFilePath(repo, 'repo')
        for (const cand of await orderRepoRuleCandidates(newPath)) {
          const txt = await fsReadText(cand)
          if (txt !== null) return { txt, path: cand, newPath }
        }
        if (repo && repo.path) {
          const legacyPath = await legacyRulesFilePath(repo)
          if (legacyPath !== newPath) {
            for (const cand of await rulePathCandidates(legacyPath)) {
              const ltxt = await fsReadText(cand)
              if (ltxt !== null) return { txt: ltxt, path: cand, newPath }
            }
          }
        }
        return { txt: null, path: newPath, newPath }
      }

      // 生效来源：显式偏好（git-repos.json 的 ruleScope）优先于文件存在性推断——
      // ruleScope='global' 时即使仓库文件存在也走全局（切回全局真正起效）；
      // ruleScope='repo' 但文件缺失/非法时落回全局，不留死路。
      async function loadEffectiveRules(repo) {
        const pref = await getRuleScopePref(repo)
        const rr = await readRepoRules(repo)
        if (rr.txt !== null && pref !== 'global') {
          const parsed = parseRulesYaml(rr.txt)
          if (!validateRules(parsed)) return { source: 'repo', path: rr.path, system_prompt: parsed.system_prompt, user_context: parsed.user_context }
        }
        const defPath = await rulesFilePath(repo, 'global')
        for (const cand of await rulePathCandidates(defPath)) {
          const defTxt = await fsReadText(cand)
          if (defTxt === null) continue
          const parsed = parseRulesYaml(defTxt)
          if (!validateRules(parsed)) return { source: 'global', path: cand, system_prompt: parsed.system_prompt, user_context: parsed.user_context }
        }
        const builtin = builtinRules()
        return { source: 'builtin', path: null, system_prompt: builtin.system_prompt, user_context: builtin.user_context }
      }

      // 是否「未经编辑的内置默认」（pristine）：内容与任一版内置默认（当前版或 LEGACY
      // 历史版）一致即视为从未编辑过。ensureDefaultRules 与 importLegacyRules 共用。
      function isBuiltinDefaultText(text, norm) {
        for (const set of [DEFAULT_RULES, ...LEGACY_DEFAULT_RULES]) {
          if (norm(text) === norm(emitRulesYaml(set.zh)) || norm(text) === norm(emitRulesYaml(set.en))) return true
        }
        return false
      }

      // 确保全局默认规则文件存在；仅当其内容仍是未经修改的内置版本（中或英）时，
      // 才随语言切换重写为当前语言版本——用户编辑过的文件绝不覆盖。
      async function ensureDefaultRules() {
        const defPath = await rulesFilePath(null, 'global')
        const cur = await fsReadText(defPath)
        const want = emitRulesYaml(builtinRules())
        const norm = (s) => String(s || '').replace(/\r\n/g, '\n').trim()
        const pristine = cur !== null && isBuiltinDefaultText(cur, norm)
        if (cur === null || (pristine && norm(cur) !== norm(want))) {
          try { await writeTextAnywhere(defPath, want) } catch (e) { console.error('[git-panel] 创建默认规则失败', e) }
        }
      }

      // ============ 老规则目录一次性导入（profile 化迁移） ============
      // profile 化之前 dshHome() 一直指到共享目录，老用户的规则全在那里；桌面版把数据目录
      // 换到 profile 下之后，老规则从未被搬过来——于是编辑器切「仓库专属规则」看到的只是
      // 新目录里的默认副本（本次故障的根因）。这里在启动/首次扫描时按「只加不覆盖」补一份：
      //   - 目标缺失 → 复制；
      //   - 目标是自动生成物（全局默认：未经编辑的内置默认；仓库专属：与当前全局默认
      //     逐字相同，即 Host 以当前生效规则为底创建的副本）→ 用老目录那份替换；
      //   - 目标已被用户编辑过 → 不动。
      // 共享目录里的原文件**永不删除**（随时可回退旧版本）。
      let legacyRulesImportedP = null
      function importLegacyRules() {
        if (!legacyRulesImportedP) {
          legacyRulesImportedP = importLegacyRulesOnce().catch((e) => {
            console.error('[git-panel] 老规则目录导入失败', e)
            return []
          })
        }
        return legacyRulesImportedP
      }

      async function importLegacyRulesOnce() {
        const target = await rulesDir()
        const shared = sharedRulesDir()
        if (!shared || shared === target) return [] // web 形态：两者同一目录，没有可导入的来源
        let entries = []
        try { entries = await fs.listDir(await fs.resolve(shared)) } catch (e) { return [] }
        const norm = (s) => String(s || '').replace(/\r\n/g, '\n').trim()
        const defText = await globalDefaultText()
        const defNorm = defText === null ? null : norm(defText)
        const imported = []
        for (const entry of entries) {
          if (!entry || entry.type !== 'file') continue
          const name = entry.name
          if (!/\.ya?ml$/i.test(name) || /\.bak/i.test(name)) continue
          const src = joinPath(shared, name)
          const srcText = await fsReadText(src)
          if (srcText === null) continue
          const dstPath = joinPath(target, name)
          const dstText = await fsReadText(dstPath)
          let take = false
          if (dstText === null) take = true // 目标缺失（常见：根本没搬过来）
          else if (norm(dstText) === norm(srcText)) continue // 内容一致，无需动作
          else if (name.toLowerCase() === 'default.yaml') take = isBuiltinDefaultText(dstText, norm)
          else if (defNorm !== null && norm(dstText) === defNorm) take = true
          if (!take) continue
          const okW = await writeTextAnywhere(dstPath, srcText)
          if (okW) imported.push(name)
        }
        if (imported.length > 0) {
          await audit({ op: 'rules-import', from: shared, to: target, files: imported.join(',') })
          console.log('[git-panel] 已从老规则目录导入 ' + imported.length + ' 个文件: ' + imported.join(', '))
        }
        return imported
      }

      // ============ 仓库发现（BFS，跳过重目录，上限防失控） ============
      // discoverRepos 是纯发现函数（不碰全局 repos 表），结果统一由 activateRepos
      // 激活——扫描缓存命中路径也走同一入口，保证 repos 表语义唯一。
      async function discoverRepos(root) {
        let rootTarget
        try { rootTarget = await fs.resolve(root) } catch (e) { return fail(fmt(tr('errBadDir'), { p: root })) }
        let info = null
        try { info = await fs.stat(rootTarget) } catch (e) { /* ignore */ }
        if (!info || info.type !== 'directory') return fail(fmt(tr('errNotDir'), { p: root }))
        const found = []
        const queue = [{ target: rootTarget, depth: 0 }]
        let dirCount = 0
        while (queue.length > 0 && dirCount < SCAN.maxDirs && found.length < SCAN.maxRepos) {
          const item = queue.shift()
          dirCount++
          let entries = []
          try { entries = await fs.listDir(item.target) } catch (e) { continue }
          for (const entry of entries) {
            if (entry.name === '.git' && (entry.type === 'directory' || entry.type === 'file')) {
              const p = fs.processPath(item.target)
              found.push({ path: p, name: p.split(/[\\/]/).filter(Boolean).pop() || p })
              continue
            }
            if (entry.type === 'directory' && item.depth < SCAN.maxDepth && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.') && dirCount + queue.length < SCAN.maxDirs) {
              queue.push({ target: entry.target, depth: item.depth + 1 })
            }
          }
        }
        found.sort((a, b) => a.path.localeCompare(b.path))
        const rootNorm = (fs.processPath(rootTarget) || root).replace(/[\\/]+$/, '')
        const seen = new Set()
        const list = []
        for (const r of found) {
          let rel = r.path
          if (r.path === rootNorm) rel = '.'
          else if (r.path.startsWith(rootNorm + '\\') || r.path.startsWith(rootNorm + '/')) rel = r.path.slice(rootNorm.length + 1)
          const id = rel === '.' ? r.name : rel
          if (seen.has(id)) continue
          seen.add(id)
          list.push({ id, name: r.name, path: r.path, rel })
        }
        return ok({ root: rootNorm, count: list.length, repos: list })
      }

      // repos 表只保留「当前激活 root」的仓库：repoId 是 root 内相对路径，跨 root 可冲突
      function activateRepos(list) {
        repos.clear()
        for (const r of list) repos.set(r.id, r)
      }

      // ============ 扫描缓存（内存 + $DSH_HOME 磁盘两级） ============
      // 动机：大项目全量 BFS 很慢，而仓库列表是低频变化数据。
      //   - 内存层：进程内按 root 缓存，切换项目再切回秒开；
      //   - 磁盘层：$DSH_HOME/git-panel/scan-cache.json，重启 dsh web 后首扫也能命中；
      //   - 新鲜度：命中时并行 stat 每条 repo 的 .git（过滤已删除仓库），同时后台静默
      //     重扫 self-heal（新克隆的仓库下次激活生效）；面板「重新扫描」按钮带 force
      //     始终走全扫，是用户可见的兜底刷新手段。
      const SCAN_CACHE_TTL_MS = 7 * 24 * 3600 * 1000 // 磁盘层卫生 TTL（条目新鲜度靠校验与后台重扫，不靠 TTL）
      const SCAN_CACHE_MAX_ROOTS = 50
      const scanCache = new Map() // rootCacheKey(root) → { root, scannedAt, repos: [{id,name,path,rel}] }
      let scanCacheLoadPromise = null
      let scanCacheWriteChain = Promise.resolve()
      const inflightRescans = new Set() // 后台重扫 single-flight（按 root key）
      let currentRootKey = null // 最近一次 scan RPC 激活的 root（后台重扫激活守卫）

      // 缓存键规范化与注册表键同一实现（见 normPathKey）
      function rootCacheKey(root) { return normPathKey(root) }

      async function scanCacheFilePath() {
        const home = await dshHome()
        return home ? joinPath(home, 'git-panel', 'scan-cache.json') : null
      }

      // 磁盘缓存只在首次 scan 时读取一次；损坏 JSON / 版本不符 / 过期 / 结构不符的条目静默丢弃。
      // version 2 = 默认扫描深度降为 1（对齐 VS Code）后的格式：旧条目的仓库列表是深度 10
      // 时代的扫描结果，直接复用会让已被深度屏蔽的嵌套仓库继续显示到 7 天 TTL 过期，必须整体作废。
      function loadScanCache() {
        if (scanCacheLoadPromise) return scanCacheLoadPromise
        scanCacheLoadPromise = (async () => {
          const p = await scanCacheFilePath()
          if (!p) return
          const raw = await fsReadText(p)
          if (!raw) return
          let data = null
          try { data = JSON.parse(raw) } catch (e) { return }
          if (!data || data.version !== 2) return
          const entries = data && Array.isArray(data.entries) ? data.entries : []
          const now = Date.now()
          for (const e of entries) {
            if (!e || typeof e.root !== 'string' || !Array.isArray(e.repos)) continue
            if (typeof e.scannedAt !== 'number' || now - e.scannedAt > SCAN_CACHE_TTL_MS) continue
            const reposList = []
            let bad = false
            for (const r of e.repos) {
              if (!r || typeof r.id !== 'string' || typeof r.name !== 'string' || typeof r.path !== 'string' || typeof r.rel !== 'string') { bad = true; break }
              reposList.push({ id: r.id, name: r.name, path: r.path, rel: r.rel })
            }
            if (bad) continue
            scanCache.set(rootCacheKey(e.root), { root: e.root, scannedAt: e.scannedAt, repos: reposList })
          }
        })().catch(() => {})
        return scanCacheLoadPromise
      }

      // 写盘串行化（与 audit 同一理由：整体回写非原子，并发写会互相覆盖）
      function scheduleScanCacheSave() {
        scanCacheWriteChain = scanCacheWriteChain.then(async () => {
          const p = await scanCacheFilePath()
          if (!p) return
          const entries = Array.from(scanCache.values())
            .sort((a, b) => b.scannedAt - a.scannedAt)
            .slice(0, SCAN_CACHE_MAX_ROOTS)
          const okW = await writeTextAnywhere(p, JSON.stringify({ version: 2, entries }, null, 2) + '\n')
          if (!okW) console.error('[git-panel] 扫描缓存写盘失败: ' + p)
        }).catch(() => {})
        return scanCacheWriteChain
      }

      function updateScanCache(rootNorm, list) {
        const key = rootCacheKey(rootNorm)
        scanCache.delete(key) // delete+set：刷新插入序（LRU 语义由写盘时按 scannedAt 排序截断兜底）
        scanCache.set(key, { root: rootNorm, scannedAt: Date.now(), repos: list })
        scheduleScanCacheSave()
      }

      // 命中校验：并行 stat 每条 repo 的 .git（目录形态，或 worktree/submodule 的
      // .git 文件形态），过滤已删除/已移走的仓库；几十条的开销远低于一次全量 BFS
      async function validateCachedRepos(list) {
        const checks = await Promise.all(list.map(async (r) => {
          try {
            const t = await fs.resolve(joinPath(r.path, '.git'))
            const st = await fs.stat(t)
            return st && (st.type === 'directory' || st.type === 'file') ? r : null
          } catch (e) { return null }
        }))
        return checks.filter(Boolean)
      }

      function repoListSignature(list) {
        return list.map((r) => r.id + ' ' + r.path).join('\u0001')
      }

      // 后台静默重扫（single-flight）：仓库集有变化时更新缓存；
      // 仅当该 root 仍是面板当前激活 root 时才替换 live repos 表——否则用户已切走，
      // 不能把别的 root 的仓库灌进来（竞态守卫，check 与 activate 之间无 await）
      function backgroundRescan(root) {
        const key = rootCacheKey(root)
        if (inflightRescans.has(key)) return
        inflightRescans.add(key)
        discoverRepos(root).then((res) => {
          inflightRescans.delete(key)
          if (!res || !res.ok) return
          const prev = scanCache.get(key)
          if (prev && repoListSignature(prev.repos) === repoListSignature(res.repos)) return
          updateScanCache(res.root, res.repos)
          if (currentRootKey === key) activateRepos(res.repos)
        }, () => { inflightRescans.delete(key) })
      }

      // 全量扫描（force / 缓存未命中路径）：激活结果并刷新两级缓存；
      // 扫描期间用户切走（currentRootKey 已变）则只更新缓存、不动 live 表
      //（与 backgroundRescan 同一竞态守卫口径，防止旧 root 的慢扫描覆盖新 root）
      async function scanRepos(root, key) {
        const res = await discoverRepos(root)
        if (res.ok) {
          if (currentRootKey === key) activateRepos(res.repos)
          updateScanCache(res.root, res.repos)
        }
        return res
      }

      // ============ git 状态（porcelain v1 -z） ============
      function parseStatusZ(text) {
        const entries = []
        let i = 0
        while (i < text.length) {
          if (i + 3 > text.length) break
          const x = text[i]
          const y = text[i + 1]
          i += 3
          let path = ''
          while (i < text.length) {
            const c = text[i]
            if (c === '\u0000') { i++; break }
            path += c
            i++
          }
          if (path === '') continue
          let orig = null
          if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
            orig = ''
            while (i < text.length) {
              const c = text[i]
              if (c === '\u0000') { i++; break }
              orig += c
              i++
            }
          }
          entries.push({ x, y, path, orig })
        }
        return entries
      }

      // 未合并（冲突）判定：porcelain v1 中 x/y 任一为 'U'，或 AA / DD 组合。
      // 这类条目在 index 里有 1/2/3 三个阶段，既不是「已暂存」也不是「未暂存的改动」，
      // 必须单独成组——否则会被同时算进 staged 与 unstaged，用户看到的是两个可操作
      // 分组，而任何针对它们的 add/reset 都只会让状态更乱。
      function isUnmerged(x, y) {
        if (x === 'U' || y === 'U') return true
        return (x === 'A' && y === 'A') || (x === 'D' && y === 'D')
      }

      async function repoStatus(repo) {
        // 5 条只读命令互相无依赖，并行执行把状态刷新延迟降到最慢的一条。
        // rev-parse -q --verify MERGE_HEAD：合并进行中（含冲突已解决但未提交）时退出码 0，
        // 面板据此提供「中止合并」出口——仅看未合并条目会漏掉「冲突已全部解决但仍未提交」的状态。
        const [branchR, headR, statusR, upR, mergeHeadR] = await Promise.all([
          gitRun(repo.path, ['symbolic-ref', '--short', '-q', 'HEAD'], { maxBytes: 4096, timeoutMs: 30000 }),
          gitRun(repo.path, ['rev-parse', '--short', 'HEAD'], { maxBytes: 4096, timeoutMs: 30000 }),
          gitRun(repo.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { maxBytes: 4 * 1024 * 1024, timeoutMs: 30000, readOnly: true }),
          gitRun(repo.path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { maxBytes: 4096, timeoutMs: 30000 }),
          gitRun(repo.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { maxBytes: 4096, timeoutMs: 30000 })
        ])
        let branch = null
        if (branchR.code === 0) branch = (branchR.text || '').trim()
        if (!branch) branch = headR.code === 0 ? '(detached @' + (headR.text || '').trim() + ')' : '(' + tr('noCommits') + ')'
        const entries = statusR.code === 0 ? parseStatusZ(statusR.text) : []
        const staged = []
        const unstaged = []
        const untracked = []
        const conflicted = []
        for (const e of entries) {
          if (e.x === '?' && e.y === '?') { untracked.push({ path: e.path, x: '?', y: '?', orig: null }); continue }
          if (e.x === '!' && e.y === '!') continue
          if (isUnmerged(e.x, e.y)) { conflicted.push({ path: e.path, x: e.x, y: e.y, orig: e.orig }); continue }
          if (e.x !== ' ' && e.x !== '?' && e.x !== '!') staged.push({ path: e.path, x: e.x, y: e.y, orig: e.orig })
          if (e.y !== ' ' && e.y !== '?' && e.y !== '!') unstaged.push({ path: e.path, x: e.x, y: e.y, orig: e.orig })
        }
        let upstream = null
        let aheadBehind = null
        if (upR.code === 0 && !/^fatal:/.test(upR.errText)) {
          upstream = (upR.text || '').trim()
          const abR = await gitRun(repo.path, ['rev-list', '--left-right', '--count', 'HEAD...@{u}'], { maxBytes: 4096, timeoutMs: 30000 })
          if (abR.code === 0) {
            const parts = (abR.text || '').trim().split(/\s+/)
            // --left-right --count 输出 "<左> <右>"：左 = HEAD 独有（领先 ahead），右 = 上游独有（落后 behind）
            if (parts.length === 2) aheadBehind = { ahead: parseInt(parts[0], 10) || 0, behind: parseInt(parts[1], 10) || 0 }
          }
        }
        // 「其它进行中的操作」（rebase / cherry-pick / revert）判定：面板只把 MERGE_HEAD
        // 当合并中间态，但这三种状态同样把 index 留在未合并阶段、同样出现在冲突分组里，
        // 而它们的收尾出口（--continue / --skip / --abort）都不在面板里。不区分就会把
        // 「解决完冲突提交即可完成合并」这句指引说错——rebase 下提交虽能被 git 接受
        // （实测会用自己的提交信息替换掉原提交信息），仍应引导回终端 --continue。
        // 成本控制：3 条 ref 探测只在下述两种状态下付，常规刷新（有分支、无冲突）零开销——
        //   - 有未合并条目：冲突分组的指引文案要区分「合并」与「rebase/cherry-pick/revert」；
        //   - HEAD detached：rebase 全程在 detached HEAD 上，冲突已解决完的那一段
        //     （分组里看不到任何冲突）同样需要这段指引。
        // 不用 `git rev-parse --git-path a b c d` 省进程：实测第二个参数起被当作 revision
        // 直接 fatal；改用文件存在性探测则要处理 worktree 下位于 .git 之外的 gitdir。
        const detachedHead = branchR.code !== 0 && headR.code === 0
        let otherOp = null
        if (conflicted.length > 0 || detachedHead) {
          const [rbR, cpR, rvR] = await Promise.all([
            gitRun(repo.path, ['rev-parse', '-q', '--verify', 'REBASE_HEAD'], { maxBytes: 4096, timeoutMs: 30000 }),
            gitRun(repo.path, ['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'], { maxBytes: 4096, timeoutMs: 30000 }),
            gitRun(repo.path, ['rev-parse', '-q', '--verify', 'REVERT_HEAD'], { maxBytes: 4096, timeoutMs: 30000 })
          ])
          otherOp = rbR.code === 0 ? 'rebase' : cpR.code === 0 ? 'cherry-pick' : rvR.code === 0 ? 'revert' : null
        }
        const mergeMessage = mergeHeadR.code === 0 ? await mergeMessageOf(repo) : null
        // headShort：提交前的 HEAD 短 hash 本来就为 detached 文案取过（headR），顺手回传。
        // 「提交成功但推送失败」的弹窗要用它说明「撤回后又回到了哪个提交」，让用户有得核对。
        const headShort = headR.code === 0 ? (headR.text || '').trim() : null
        return ok({ branch, headShort, upstream, aheadBehind, staged, unstaged, untracked, conflicted, mergeInProgress: mergeHeadR.code === 0, otherOp, mergeMessage, statusError: statusR.code === 0 ? null : (statusR.errText || statusR.text).slice(0, 200) })
      }

      // 合并提交信息：git 收尾合并用的是 .git/MERGE_MSG（`git commit --no-edit` 的来源），
      // 面板把它的主题显示在「完成合并」按钮上，免得用户点下去才知道会写进什么。
      // --git-path 在 worktree / 分离 gitdir 下给出绝对路径，故两种形态都要接；
      // 取第一个非注释行（MERGE_MSG 里还带着 "# Conflicts:" 这类注释行）。
      async function mergeMessageOf(repo) {
        const r = await gitRun(repo.path, ['rev-parse', '--git-path', 'MERGE_MSG'], { maxBytes: 4096, timeoutMs: 30000 })
        if (r.code !== 0) return null
        const p = (r.text || '').trim()
        if (!p) return null
        const abs = /^([A-Za-z]:[\\/]|[\\/])/.test(p) ? p : joinPath(repo.path, p)
        const text = await fsReadText(abs)
        if (text === null) return null
        const subject = String(text).split('\n').map((l) => l.trim()).find((l) => l !== '' && !l.startsWith('#'))
        return subject ? subject.slice(0, 200) : null
      }

      // repoStatus + 变更集成员校验（stage/unstage/discard/prepareGenerate/fileDiff
      // 共用）：状态读取失败或 files 含变更集外路径时返回 fail——与写操作同一标准，
      // 防任意路径被当作操作目标；errKey 选违例文案（unstage 用 errNotStaged，其余
      // errNotChanged）。通过则返回 { status, known }。分组名即 status 的键
      // （staged/unstaged/untracked/conflicted），调用方按需传入。
      async function checkFilesInGroups(repo, files, groups, errKey) {
        const status = await repoStatus(repo)
        if (!status.ok) return fail(fmt(tr('errStatus'), { e: status.error }))
        const known = new Set()
        for (const g of groups) for (const f of status[g]) known.add(f.path)
        for (const f of files) if (!known.has(f)) return fail(fmt(tr(errKey), { f }))
        return ok({ status, known })
      }

      // ============ diff（只读） ============
      // full=true 时用 -U1000000（超大上下文）让单个 hunk 覆盖整个文件：
      // 输出仍是标准 unified diff，前端 parseDiff 零改动，改动行照常红绿高亮、
      // 其余行作为上下文行渲染。全文输出超过 1MB 时截断并附 note 行提示。
      const DIFF_FULL_U = '-U1000000'
      const DIFF_FULL_MAX = 1024 * 1024
      const capFullText = (text, full) => full && text.length > DIFF_FULL_MAX
        ? text.slice(0, DIFF_FULL_MAX).replace(/\n+$/, '') + '\n\\ ' + tr('fullTruncated')
        : text
      async function fileDiff(repo, path, group, hash, full) {
        // 提交内单文件 diff：与第一父提交比较（合并提交取 first-parent 语义）；
        // 根提交无父提交，`hash^` 会报 bad revision → 回退 git show（对空树的全量 diff，
        // 输出同样是 diff --git 头 + hunk，前端 parseDiff 无需区分；根提交全文件皆新增，
        // 上下文参数无意义，回退分支不带 -U）
        if (group === 'commit') {
          const base = full ? ['diff', hash + '^', hash, DIFF_FULL_U] : ['diff', hash + '^', hash]
          const r = await gitRun(repo.path, base.concat(['--', path]), { maxBytes: 512 * 1024, timeoutMs: 60000 })
          let text = (r.text || '').trim()
          if (r.code !== 0) {
            const s = await gitRun(repo.path, ['show', '--format=', hash, '--', path], { maxBytes: 512 * 1024, timeoutMs: 60000 })
            if (s.code !== 0) return fail(fmt(tr('errDiff'), { e: (s.errText || s.text).slice(0, 200) }))
            text = (s.text || '').trim()
          }
          return ok({ text: capFullText(text, full) || tr('noDiff'), kind: group })
        }
        if (group === 'untracked') {
          const fullPath = joinPath(repo.path, path)
          let target = null
          try { target = await fs.resolve(fullPath) } catch (e) { /* ignore */ }
          let info = null
          try { info = target ? await fs.stat(target) : null } catch (e) { /* ignore */ }
          if (info && info.type === 'directory') {
            // 未跟踪目录：列出目录树（两层，上限 200 条）
            const lines = []
            lines.push(fmt(tr('dirLabel'), { p: path }))
            lines.push('')
            const queue = [{ target, depth: 0 }]
            let count = 0
            while (queue.length > 0 && count < 200) {
              const item = queue.shift()
              let entries = []
              try { entries = await fs.listDir(item.target) } catch (e) { continue }
              for (const entry of entries) {
                count++
                if (count > 200) { lines.push(tr('truncated')); break }
                const rel = path.replace(/\/+$/, '') + '/' + entry.name
                if (entry.type === 'directory') {
                  lines.push('+' + rel + '/')
                  if (item.depth < 2) queue.push({ target: entry.target, depth: item.depth + 1 })
                } else {
                  lines.push('+' + rel)
                }
              }
              if (count > 200) break
            }
            return ok({ text: lines.join('\n').slice(0, 500 * 1024), kind: 'untracked' })
          }
          const content = await fsReadText(fullPath)
          if (content === null) return ok({ text: tr('errBinary'), kind: 'untracked' })
          const allLines = content.split('\n')
          // 未跟踪文件本就整文件展示（合成全 + 行的 diff）；全文模式仅放宽行数上限
          const LIMIT = full ? 20000 : 4000
          const capped = allLines.slice(0, LIMIT).map((l) => '+' + l).join('\n')
          const text = 'diff --git a/' + path + ' b/' + path + '\nnew file mode 100644\n--- /dev/null\n+++ b/' + path + '\n@@ -0,0 +1,' + Math.min(LIMIT, allLines.length) + ' @@\n' + capped
          return ok({ text: capFullText(text, full).slice(0, 500 * 1024), kind: 'untracked' })
        }
        // 冲突（未合并）文件：不展示 git 的组合 diff（diff --cc 的双列前缀 @@/`+ `/` -`
        // 不适配前端 parseDiff 的单列解析），直接给工作区文件全文——里面本来就带
        // <<<<<<< / ======= / >>>>>>> 冲突标记，正是解决冲突需要的视图。
        // 删除类冲突（DD/DU/UD）工作区可能没有该文件，或文件是二进制 → 明确提示而非空白。
        if (group === 'conflicted') {
          const content = await fsReadText(joinPath(repo.path, path))
          if (content === null) return ok({ text: tr('conflictNoContent'), kind: 'conflicted' })
          const allLines = content.split('\n')
          const LIMIT = full ? 20000 : 4000
          const capped = allLines.slice(0, LIMIT).map((l) => '+' + l).join('\n')
          const text = 'diff --git a/' + path + ' b/' + path + '\n--- a/' + path + '\n+++ b/' + path + '\n@@ -0,0 +1,' + Math.min(LIMIT, allLines.length) + ' @@\n' + capped
          return ok({ text: capFullText(text, full).slice(0, 500 * 1024), kind: 'conflicted' })
        }
        const args = (group === 'staged' ? ['diff', '--staged'] : ['diff']).concat(full ? [DIFF_FULL_U] : [], ['--', path])
        const r = await gitRun(repo.path, args, { maxBytes: 512 * 1024, timeoutMs: 60000 })
        if (r.code !== 0) return fail(fmt(tr('errDiff'), { e: (r.errText || r.text).slice(0, 200) }))
        const text = (r.text || '').trim()
        return ok({ text: capFullText(text, full) || tr('noDiff'), kind: group })
      }

      // ============ 图片预览（diff 抽屉对二进制图片直读） ============
      // 版本语义（旧版 revspec / 新版来源）：
      //   untracked：无旧版；新版 = 工作区文件
      //   unstaged ：旧版 = index(:path)；新版 = 工作区文件（工作区已删除时无新版）
      //   staged   ：旧版 = HEAD:path；新版 = index(:path)（rename 旧版在 orig 路径）
      //   commit   ：旧版 = hash^:path（新增文件/根提交无旧版）；新版 = hash:path
      // 工作区文件走 fs.readBytes；git 对象走 cat-file blob（spawnRawBytes 收原始
      // 字节）。单图上限 IMAGE_MAX_BYTES（RPC 按 base64 文本传 data URL，
      // 8MB → ~10.7MB 字符串；DSH 的 /api 通道请求体上限 300MB，而图片只在响应方向，
      // 本插件的 /git-panel 通道入站上限 32MB 与之无关）；超限返回 oversize 标记，
      // 由前端提示而非传坏图。任何读取异常一律归为 image:null（前端显示无此版本）。
      const IMAGE_MAX_BYTES = 8 * 1024 * 1024
      const IMAGE_MIMES = {
        png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
        webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml'
      }
      function imageMime(path) {
        const m = /\.([a-z0-9]+)$/i.exec(String(path || ''))
        return m ? (IMAGE_MIMES[m[1].toLowerCase()] || null) : null
      }
      // 字节 → base64：文件态有 Buffer；动态包沙箱可能没有，退回分块拼 binary string 走 btoa
      function bytesToBase64(bytes) {
        if (typeof Buffer !== 'undefined' && Buffer.from) return Buffer.from(bytes).toString('base64')
        let bin = ''
        for (let i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + 0x8000, bytes.length)))
        }
        return btoa(bin)
      }
      function concatChunks(chunks, total) {
        if (typeof Buffer !== 'undefined' && Buffer.concat) return Buffer.concat(chunks)
        const out = new Uint8Array(total)
        let off = 0
        for (let i = 0; i < chunks.length; i++) { out.set(chunks[i], off); off += chunks[i].length }
        return out
      }
      async function imageFromGit(repo, revspec, mime) {
        try {
          const s = await gitRun(repo.path, ['cat-file', '-s', revspec], { maxBytes: 4096, timeoutMs: 30000 })
          if (s.code !== 0) return { image: null }
          const size = parseInt((s.text || '').trim(), 10)
          if (!isFinite(size) || size < 0) return { image: null }
          if (size > IMAGE_MAX_BYTES) return { image: null, oversize: true, size }
          const r = await spawnRawBytes(['git', '-c', 'core.quotepath=false', '-c', 'color.ui=false', '-c', 'core.pager=cat', 'cat-file', 'blob', revspec], repo.path, { maxBytes: IMAGE_MAX_BYTES + 4096, timeoutMs: 60000 })
          if (r.code !== 0 || !r.bytes || !r.bytes.length) return { image: null }
          return { image: { dataUrl: 'data:' + mime + ';base64,' + bytesToBase64(r.bytes), bytes: size } }
        } catch (e) { return { image: null } }
      }
      async function imageFromWorktree(repo, path, mime) {
        try {
          if (path.endsWith('/')) return { image: null }
          const fullPath = joinPath(repo.path, path)
          const target = await fs.resolve(fullPath)
          const info = target ? await fs.stat(target) : null
          if (!info || info.type !== 'file') return { image: null }
          if (info.size > IMAGE_MAX_BYTES) return { image: null, oversize: true, size: info.size }
          const bytes = await fs.readBytes(target, undefined, IMAGE_MAX_BYTES + 1)
          if (!bytes || !bytes.length) return { image: null }
          return { image: { dataUrl: 'data:' + mime + ';base64,' + bytesToBase64(bytes), bytes: info.size } }
        } catch (e) { return { image: null } }
      }
      // git 仓库内相对路径健全性：commit 组的 orig（rename 旧路径）来自前端，进
      // revspec 前做白名单式校验（无反斜杠/绝对前缀/空、.、.. 分段——git 树路径
      // 本就不含这些；工作区分组的 path 另有变更集成员校验兜底）
      function saneRepoPath(p) {
        if (!p || typeof p !== 'string' || p.length > 1024 || p.indexOf('\\') >= 0 || p.startsWith('/')) return null
        const segs = p.split('/')
        for (let i = 0; i < segs.length; i++) if (!segs[i] || segs[i] === '.' || segs[i] === '..') return null
        return p
      }

      // ============ AI 生成提交信息 ============
      // 生成 token 预算：推理模型（reasoning）会先思考再输出正文，正文需要独立额度。
      // 8000 只是上限（正常 commit message 只花几百），并按模型声明的 maxTokens 自动收窄。
      const MAX_GEN_TOKENS = 8000
      // 生成模型配置：$DSH_HOME/git-panel/generate-model.json
      //   {provider, model, reasoningEffort} | null（null = 跟随会话默认）
      // reasoningEffort 取值 off/high/max（adapter 合法值）或 null（跟随默认）；
      // 传非法值会被 adapter 拒绝，host 捕获后回退为不传（跟随默认），绝不报错。
      async function genModelConfigPath() {
        const home = await dshHome()
        return home ? joinPath(home, 'git-panel', 'generate-model.json') : null
      }
      async function loadGenModelConfig() {
        const p = await genModelConfigPath()
        if (!p) return null
        const raw = await fsReadText(p)
        if (!raw) return null
        try {
          const j = JSON.parse(raw)
          if (j && typeof j === 'object' && typeof j.provider === 'string' && j.provider && typeof j.model === 'string' && j.model) {
            const effort = j.reasoningEffort === 'off' || j.reasoningEffort === 'high' || j.reasoningEffort === 'max' ? j.reasoningEffort : null
            return { provider: j.provider, model: j.model, reasoningEffort: effort }
          }
        } catch (e) { /* 损坏配置按未配置处理 */ }
        return null
      }
      async function saveGenModelConfig(cfg) {
        const p = await genModelConfigPath()
        if (!p) return fail(tr('errNoRulesHome'))
        const content = cfg === null ? 'null\n' : JSON.stringify(cfg, null, 2) + '\n'
        const okW = await writeTextAnywhere(p, content)
        if (!okW) return fail(fmt(tr('errRulesWrite'), { p }))
        return ok({ configured: cfg })
      }

      // ============ 生成用量账（默认关闭，需 genUsage=true 开启）============
      // 动机：git-panel 直接调 llm.stream 生成提交信息，不走 agent loop、不产生任何会话
      // 事件，因此会话级 token 统计（如 zcode-usage-stats，只读会话持久化流里的
      // assistant/message.usage）天然看不到这些消耗。账本把每次生成的 usage 分片累积成
      // profile 级共享 JSON（$DSH_HOME/git-panel/gen-usage.json，与 rules/logs 同目录），
      // 作为任何统计工具的潜在数据源。开关存 config.json 的 genUsage 键，缺省 false——
      // 升级后行为逐字节不变，需在「生成模型配置」弹窗手动开启。
      async function genUsageConfigPath() {
        const home = await dshHome()
        return home ? joinPath(home, 'git-panel', 'config.json') : null
      }
      async function genUsageLedgerPath() {
        const home = await dshHome()
        return home ? joinPath(home, 'git-panel', 'gen-usage.json') : null
      }
      async function loadGenUsageEnabled() {
        const p = await genUsageConfigPath()
        if (!p) return false
        const raw = await fsReadText(p)
        if (!raw) return false
        try {
          const j = JSON.parse(raw)
          return !!(j && typeof j === 'object' && j.genUsage === true)
        } catch (e) { return false }
      }
      async function saveGenUsageEnabled(enabled) {
        const p = await genUsageConfigPath()
        if (!p) return fail(tr('errNoRulesHome'))
        // 读改写而非盲写：config.json 可能已有其它键，只动 genUsage 一个键
        let existing = {}
        const raw0 = await fsReadText(p)
        if (raw0) { try { existing = JSON.parse(raw0) || {} } catch (e) { /* 损坏按空对象 */ } }
        existing.genUsage = enabled === true
        const okW = await writeTextAnywhere(p, JSON.stringify(existing, null, 2) + '\n')
        if (!okW) return fail(fmt(tr('errRulesWrite'), { p }))
        return ok({ enabled })
      }
      // 本地日期键（与 zcode 的 dateKey 同口径，按机器本地时区折叠）
      function genUsageDateKey(ms) {
        const d = new Date(ms)
        const m = String(d.getMonth() + 1).padStart(2, '0')
        const day = String(d.getDate()).padStart(2, '0')
        return d.getFullYear() + '-' + m + '-' + day
      }
      // rollup：把一条生成记录并入账本（纯函数、返回新对象不改入参——便于测试钉口径）。
      // rec.usage 为 null 时只计 calls、token 全 0（adapter 不给 usage 的场景）。
      // totalTokens 缺失时按 input+output+cacheRead+cacheWrite 兜底求和。
      function rollupGenUsage(ledger, rec) {
        const src = (ledger && typeof ledger === 'object' && ledger.days && typeof ledger.days === 'object') ? JSON.parse(JSON.stringify(ledger)) : { version: 1, updatedAt: 0, days: {}, models: {} }
        const u = rec && rec.usage
        const input = u && typeof u.inputTokens === 'number' ? u.inputTokens : 0
        const output = u && typeof u.outputTokens === 'number' ? u.outputTokens : 0
        const cacheRead = u && typeof u.cacheReadTokens === 'number' ? u.cacheReadTokens : 0
        const cacheWrite = u && typeof u.cacheWriteTokens === 'number' ? u.cacheWriteTokens : 0
        const total = u && typeof u.totalTokens === 'number' ? u.totalTokens : input + output + cacheRead + cacheWrite
        const bump = (b) => {
          b.calls += 1
          b.input += input
          b.output += output
          b.total += total
        }
        const dayKey = genUsageDateKey(rec.at || Date.now())
        const model = (rec.provider || '') + '/' + (rec.model || 'unknown')
        const out = { version: 1, updatedAt: rec.at || Date.now(), days: {}, models: {} }
        for (const k of Object.keys(src.days || {})) out.days[k] = src.days[k]
        for (const k of Object.keys(src.models || {})) out.models[k] = src.models[k]
        const dstDay = out.days[dayKey] || (out.days[dayKey] = { calls: 0, input: 0, output: 0, total: 0 })
        bump(dstDay)
        const dstModel = out.models[model] || (out.models[model] = { calls: 0, input: 0, output: 0, total: 0 })
        bump(dstModel)
        return out
      }
      // 汇总视图（供 RPC 返回）：days 按日期升序、models 按总量降序，对齐 zcode 口径的
      // {date,total,calls} / {model,total,...} 形状，方便任何统计页直接合并。
      function summarizeGenUsage(data) {
        const days = []
        const models = []
        let calls = 0
        let input = 0
        let output = 0
        let total = 0
        for (const k of Object.keys((data && data.days) || {}).sort()) {
          const d = data.days[k]
          days.push({ date: k, calls: d.calls, input: d.input, output: d.output, total: d.total })
          calls += d.calls; input += d.input; output += d.output; total += d.total
        }
        for (const k of Object.keys((data && data.models) || {}).sort((a, b) => ((data.models[b].total || 0) - (data.models[a].total || 0)))) {
          const m = data.models[k]
          models.push({ model: k, calls: m.calls, input: m.input, output: m.output, total: m.total })
        }
        return { calls, input, output, total, days, models }
      }
      // 账本内存镜像：每进程加载一次（apply 内闭包），写盘失败也不丢本会话的账
      let genUsageMirrorLoaded = false
      let genUsageMirror = null
      async function genUsageData() {
        if (!genUsageMirrorLoaded) {
          genUsageMirrorLoaded = true
          const p = await genUsageLedgerPath().catch(() => null)
          if (p) {
            const raw = await fsReadText(p).catch(() => null)
            if (raw) {
              try {
                const j = JSON.parse(raw)
                if (j && typeof j === 'object' && j.days && typeof j.days === 'object' && j.models && typeof j.models === 'object') genUsageMirror = j
              } catch (e) { /* 损坏账本按空表处理，历史不可恢复但不影响后续记账 */ }
            }
          }
        }
        return genUsageMirror
      }
      // 记一条生成账：rollup → 更新镜像 → 落盘（写失败静默，内存里的账仍在）。
      // 只在开关开启时调用（见 runGenerate 的收尾点）。
      async function recordGenUsage(rec) {
        const cur = await genUsageData()
        const next = rollupGenUsage(cur, rec)
        genUsageMirror = next
        const p = await genUsageLedgerPath().catch(() => null)
        if (p) await writeTextAnywhere(p, JSON.stringify(next, null, 2) + '\n').catch(() => { /* 内存兜底 */ })
      }

      async function modelSelection(ignoreConfig) {
        // 优先级：配置的生成模型 → 会话默认模型 → 首个可用 provider/model
        // ignoreConfig=true 时跳过配置（用于返回「跟随当前会话模型」的真实默认）
        const configured = ignoreConfig ? null : await loadGenModelConfig().catch(() => null)
        let sel = null
        if (configured) sel = { provider: configured.provider, model: configured.model, reasoningEffort: configured.reasoningEffort || null }
        if (!sel && defaultModel && typeof defaultModel.currentSelection === 'function') {
          try {
            const s = defaultModel.currentSelection()
            if (s && s.provider && s.model) sel = { provider: s.provider, model: s.model, reasoningEffort: (s.reasoningEffort === 'off' || s.reasoningEffort === 'high' || s.reasoningEffort === 'max') ? s.reasoningEffort : null }
          } catch (e) { /* ignore */ }
        }
        if (!sel && llm) {
          try {
            const providers = llm.listProviders()
            if (providers && providers.length > 0) {
              const models = await llm.listModels(providers[0].id)
              if (models && models.length > 0) sel = { provider: providers[0].id, model: models[0].id, reasoningEffort: null }
            }
          } catch (e) { /* ignore */ }
        }
        if (!sel) return null
        let maxTokens = null
        try {
          const models = await llm.listModels(sel.provider)
          const m = models && models.find((x) => x.id === sel.model)
          if (m && Number.isSafeInteger(m.maxTokens) && m.maxTokens > 0) maxTokens = m.maxTokens
        } catch (e) { /* ignore */ }
        return { provider: sel.provider, model: sel.model, maxTokens, reasoningEffort: sel.reasoningEffort || null, configured: !!configured }
      }

      // 代码围栏剥离：LLM 常把结果包在 ```...``` 里。流式过程中实时剥前导围栏行，
      // 结束时整体剥离（仅当首尾成对包裹时）。
      function liveCleanFence(raw) {
        if (!raw.startsWith('```')) return raw
        const nl = raw.indexOf('\n')
        if (nl < 0) return ''
        return raw.slice(nl + 1)
      }
      function finalCleanFence(raw) {
        let s = String(raw || '').trim()
        const m = s.match(/^```[^\n]*\n([\s\S]*?)\n?```\s*$/)
        if (m) s = m[1]
        return s.trim()
      }

      // 生成任务表：generate 立即返回 genId，后台任务累积 chunk，Client 经 generatePoll
      // 增量取回实现流式显示（connection RPC 是请求-响应通道，无法服务端推送）。
      // 每个任务带自己的 AbortController：generateCancel 直接 abort 底层 llm.stream，
      // 不依赖「下次轮询时才发现要停」——abort 后 adapter 的 fetch 立刻中断，不再烧 token。
      const genTasks = new Map()

      // task 由调用方（generate RPC）在**准备 diff 之前**就建好并放进 genTasks，
      // 这样「读 diff 的那几百毫秒~数秒」也处在可终止状态（多文件仓库尤其明显）。
      //
      // 生成目标的两条口径：
      //   - files 非空 = Client 显式给出（通常就是 staged 路径，「暂存即选择」），逐个校验必须
      //     属于变更集，再按各文件所在组取对应 diff；
      //   - files 为空 = 「按全部改动生成」——Client 仅在暂存区为空时才发空数组。此时不校验任何
      //     外部路径，目标直接取自服务端 status 的 staged → unstaged → untracked 三组，
      //     手工构造的 RPC 也注入不了变更集外的路径。三组都为空才没有可生成的对象。
      async function prepareGenerate(task, repo, files) {
        const rules = await loadEffectiveRules(repo)
        let status
        if (files && files.length > 0) {
          const chk = await checkFilesInGroups(repo, files, ['unstaged', 'untracked', 'staged'], 'errNotChanged')
          if (!chk.ok) return chk
          status = chk.status
        } else {
          const st = await repoStatus(repo)
          if (!st.ok) return st
          status = st
        }
        const untrackedSet = new Set(status.untracked.map((f) => f.path))
        const stagedSet = new Set(status.staged.map((f) => f.path))
        let targets = files
        if (!targets || targets.length === 0) {
          const all = []
          for (const g of ['staged', 'unstaged', 'untracked']) for (const f of status[g]) all.push(f.path)
          if (all.length === 0) return fail(tr('errGenerateNoChanges'))
          targets = all
        }
        // 生成上下文预算：120KB（约 40K tokens）足够覆盖常见多文件改动；
        // 单文件 git diff 的 stdout 上限 64KB（超出会自动 spill 后读全，非硬截断）。
        const DIFF_TOTAL_BUDGET = 120 * 1024
        const DIFF_FILE_MAX = 64 * 1024
        const parts = []
        let total = 0
        let truncatedAny = false
        for (const f of targets) {
          // 逐文件检查终止标志：git diff 是串行的，不检查则 N 个文件都要跑完才停得下来
          if (task.aborted) return fail(tr('errGenStopped'))
          if (total >= DIFF_TOTAL_BUDGET) { truncatedAny = true; break }
          let text
          if (untrackedSet.has(f)) text = await untrackedGenText(repo, f)
          else {
            const r = await gitRun(repo.path, stagedSet.has(f) ? ['diff', '--staged', '--', f] : ['diff', '--', f], { maxBytes: DIFF_FILE_MAX, timeoutMs: 60000 })
            text = (r.text || '').trim() || '# 无差异: ' + f
            if (r.truncated) { text += '\n# ……（该文件 diff 过长，已截断）'; truncatedAny = true }
          }
          // 超出剩余预算时按行截断当前文件，而不是丢掉后续所有文件：
          // 保证每个文件都有代表性子集注入，模型不会只看到文件名列表
          const remain = DIFF_TOTAL_BUDGET - total
          if (text.length > remain) {
            let cut = remain
            while (cut > 0 && text[cut] !== '\n') cut--
            text = cut > 0 ? text.slice(0, cut) : text.slice(0, remain)
            text += '\n# ……（diff 过长，已截断）'
            truncatedAny = true
          }
          total += text.length
          parts.push(text)
        }
        if (truncatedAny) parts.push('# ……（diff 过长，部分内容已截断）')
        // 没有任何暂存成分时显式告知模型：上下文里的 diff 不是 staged diff，免得它按
        // 「已暂存」的假设去描述提交范围
        if (stagedSet.size === 0) parts.unshift(tr('genNoStagedNote'))
        const sel = await modelSelection()
        if (!sel) return fail(tr('errNoLlm'))
        // modelSelection 里有 listModels 的网络调用，回来后再确认一次用户没在这期间点了停止
        if (task.aborted) return fail(tr('errGenStopped'))
        const userCtx = (rules.user_context || '')
          .replaceAll('{repo_name}', repo.name)
          .replaceAll('{branch}', status.branch || '(未知)')
          .replaceAll('{file_list}', targets.map((f) => '- ' + f).join('\n'))
          .replaceAll('{staged_diff}', parts.join('\n'))
        return ok({ sel, rules, userCtx, repoPath: repo.path })
      }

      // 未跟踪文件的生成上下文：与 fileDiff 的 untracked 分支同一形态——读取内容、合成
      // 「整份新增」的 unified diff。没有它，无暂存场景下模型只能看到新文件的文件名，对新增
      // 代码无从描述；有了它，未暂存的新文件也能生成像样的提交信息。二进制 / 目录 / 读取失败
      // 退回只给名称标记（与旧行为一致的那半）。单文件行数上限让一个大新文件不至于独占整个
      // 预算，总预算仍由 prepareGenerate 的 120KB 机制兜底。
      const GEN_UNTRACKED_LINE_CAP = 2000
      async function untrackedGenText(repo, f) {
        const fullPath = joinPath(repo.path, f)
        let target = null
        try { target = await fs.resolve(fullPath) } catch (e) { /* ignore */ }
        let info = null
        try { info = target ? await fs.stat(target) : null } catch (e) { /* ignore */ }
        if (!info) return '# 新文件（未跟踪，路径已失效）: ' + f
        if (info.type === 'directory') {
          // 未跟踪目录：两层条目树（上限 200 条），让模型至少知道新增了哪些路径
          const lines = []
          const queue = [{ target, depth: 0 }]
          let count = 0
          while (queue.length > 0 && count < 200) {
            const item = queue.shift()
            let entries = []
            try { entries = await fs.listDir(item.target) } catch (e) { continue }
            for (const entry of entries) {
              count++
              if (count > 200) { lines.push('# ……（目录条目过多，已截断）'); break }
              const rel = String(f).replace(/\/+$/, '') + '/' + entry.name
              if (entry.type === 'directory') {
                lines.push('+' + rel + '/')
                if (item.depth < 2) queue.push({ target: entry.target, depth: item.depth + 1 })
              } else {
                lines.push('+' + rel)
              }
            }
            if (count > 200) break
          }
          return lines.join('\n').slice(0, 32 * 1024) || '# 新文件（未跟踪目录）: ' + f
        }
        const content = await fsReadText(fullPath)
        if (content === null) return '# 新文件（二进制，读不出内容）: ' + f
        const allLines = content.split('\n')
        const capped = allLines.slice(0, GEN_UNTRACKED_LINE_CAP).map((l) => '+' + l).join('\n')
        const more = allLines.length > GEN_UNTRACKED_LINE_CAP ? '\n# ……（新文件过长，仅前 ' + GEN_UNTRACKED_LINE_CAP + ' 行）' : ''
        return 'diff --git a/' + f + ' b/' + f + '\nnew file mode 100644\n--- /dev/null\n+++ b/' + f + '\n@@ -0,0 +1,' + Math.min(GEN_UNTRACKED_LINE_CAP, allLines.length) + ' @@\n' + capped + more
      }

      async function runGenerate(genId, prep) {
        const task = genTasks.get(genId)
        if (!task) return
        // 一个任务一个 controller：Client 的 generateCancel → ac.abort() → llm.stream 的
        // signal 触发 adapter 中断，finish chunk 以 reason.kind='aborted' 收尾。
        const ac = new AbortController()
        task.ac = ac
        const consume = async (opts, onDelta) => {
          let t = ''
          let truncated = false
          // signal 放最后：opts 将来若自带 signal，也绝不能覆盖掉中止通道
          const st = llm.stream(Object.assign({}, opts, { signal: ac.signal }))
          for await (const chunk of st) {
            if (chunk.type === 'text-delta') { t += chunk.text; if (onDelta) onDelta(t) }
            // usage 分片（DSH 契约里位于 finish 之前）：仅当用量开关开启时捕获。
            // 以最后一次为准，与框架 BlockAssembler 同口径；adapter 不给则保持 null。
            // totalTokens 缺失时当场补算（input+output+cacheRead+cacheWrite），让 poll 与
            // 客户端拿到的 usage 恒带 total——rollup 的兜底口径与这里保持同一算法。
            else if (task.captureUsage && chunk.type === 'usage') {
              const u = chunk.usage || null
              if (u && typeof u.totalTokens !== 'number') {
                u.totalTokens = (typeof u.inputTokens === 'number' ? u.inputTokens : 0) + (typeof u.outputTokens === 'number' ? u.outputTokens : 0) + (typeof u.cacheReadTokens === 'number' ? u.cacheReadTokens : 0) + (typeof u.cacheWriteTokens === 'number' ? u.cacheWriteTokens : 0)
              }
              task.usage = u
            }
            else if (chunk.type === 'finish') {
              const kind = chunk.reason && chunk.reason.kind
              if (kind === 'error' || kind === 'aborted') {
                const failure = chunk.reason.failure
                return { retry: true, message: failure && failure.message ? failure.message : fmt(tr('errGenAborted'), { m: kind }) }
              }
              if (kind === 'max-tokens' && !t) truncated = true
            }
          }
          return { retry: false, text: t, truncated }
        }
        // 用户主动终止：与「出错」走完全不同的话术。已产出的部分保留在 task.text 里
        // （onDelta 一直在回填），Client 那边输入框不会被清空，用户可据此接着改。
        const settleAborted = () => {
          task.text = finalCleanFence(task.text || '')
          task.done = true
          task.error = ''
          task.aborted = true
        }
        try {
          if (task.aborted) { settleAborted(); return } // 在 generate 与 runGenerate 的交接缝里被终止
          const base = {
            provider: prep.sel.provider,
            model: prep.sel.model,
            system: prep.rules.system_prompt || '',
            messages: [{ role: 'user', content: [{ type: 'text', text: prep.userCtx }], id: 'gitp-msg-1', source: { kind: 'user' } }],
            // 推理模型（如 deepseek-v4-pro）会先输出 reasoning 再输出正文；
            // 预算取 8000 与模型声明上限的较小值，避免小模型报错。
            maxTokens: prep.sel.maxTokens ? Math.min(MAX_GEN_TOKENS, prep.sel.maxTokens) : MAX_GEN_TOKENS,
            temperature: 0.2
          }
          const onDelta = (t) => { task.text = t }
          let res
          if (prep.sel.reasoningEffort) {
            // 思考强度：仅当用户显式配置时传递。adapter 不接受该值时会以 finish(error)
            // chunk 结束（如 UNSUPPORTED_REASONING_EFFORT），此时回退为不传强度重试，
            // 其余错误原样上报。
            res = await consume(Object.assign({}, base, { reasoningEffort: prep.sel.reasoningEffort }), onDelta)
            // 用户已点停止：绝不能再发第二次请求（那会重新开始烧 token）
            if (task.aborted) { settleAborted(); return }
            if (res.retry && /reasoning\s*effort|UNSUPPORTED_REASONING_EFFORT/i.test(res.message || '')) {
              res = await consume(base, onDelta)
            }
          } else {
            res = await consume(base, onDelta)
          }
          if (task.aborted) { settleAborted(); return }
          if (res.retry) throw new Error(res.message)
          if (res.truncated && !res.text) { task.error = tr('errGenTruncated'); task.done = true; return }
          const message = finalCleanFence(res.text || '')
          if (!message) { task.error = tr('errEmptyGen'); task.done = true; return }
          task.text = message
          task.done = true
        } catch (e) {
          // abort 落在 await 之间时会以异常形式冒出来（各家 adapter 的取消错误形态不一），
          // 只要 task.aborted 已置位就统一按「用户终止」处理，绝不显示成生成失败。
          if (task.aborted) settleAborted()
          else {
            task.error = e && e.message ? e.message : String(e)
            task.done = true
          }
        } finally {
          // 走到这里说明 stream 已收尾，controller 不必再对外暴露。
          // （generateCancel 已提前摘走并 abort 过时，这里把 null 写回同一引用也无害）
          task.ac = null
          // 用量账的单点发射（成功/失败/终止全路径都到这里）：开关开启才记——
          // rollup + 落盘 + 审计一行 generate-usage（tokensInput/tokensOutput/
          // tokensTotal/provider/model/ruleSource），全量与账本文件同口径。
          // 不 await：账本写入与审计串行化都在各自的链上，绝不阻塞任务回收。
          if (task.captureUsage && !task.usageEmitted) {
            task.usageEmitted = true
            recordGenUsage({
              at: Date.now(),
              provider: task.provider || '',
              model: task.model || '',
              usage: task.usage || null
            }).catch(() => { /* 内存兜底 */ })
            audit({
              op: 'generate-usage', repo: (prep && prep.repoPath) || '',
              genId, provider: task.provider || '', model: task.model || '',
              ruleSource: task.ruleSource || '',
              tokensInput: (task.usage && typeof task.usage.inputTokens === 'number') ? task.usage.inputTokens : 0,
              tokensOutput: (task.usage && typeof task.usage.outputTokens === 'number') ? task.usage.outputTokens : 0,
              tokensTotal: (task.usage && typeof task.usage.totalTokens === 'number') ? task.usage.totalTokens : -1,
              error: ''
            })
          }
          if (timer) timer.timeout(() => genTasks.delete(genId), 60000)
        }
      }

      // ============ 写操作执行 ============
      // 审批体系已整体移除：所有写操作（commit/pull/push/switch/stash/reset/clean/discard）
      // 由面板用户显式点击触发后直接执行，仅保留审计记录。
      async function runWriteOp(toolName, repo, op, extra) {
        let res
        try { res = await op() }
        catch (e) { res = fail(e && e.message ? e.message : String(e)) }
        await audit(Object.assign({ op: (res.ok ? 'ok' : 'fail') + ':' + toolName, repo: repo.path, error: res.error || '' }, extra || {}))
        return res
      }

      function repoOf(repoId) {
        const r = repos.get(String(repoId))
        return r || null
      }

      // repo 型 RPC 的公共前置：repoId 解析 + 缺失快速失败（约 20 个注册点共用）
      // reason='repo-missing'：Client 据此触发自愈（重扫当前工作区 + 原参数重试生成），
      // 不去匹配 errRepoMissing 的文案——那句话随语言切换就失效（与 push-no-upstream 同款约定，
      // 详见 toEnvelope 的 details.reason 透传与 api.js unwrapRpc 的摊平）。
      const withRepo = (fn) => async (args) => {
        const repo = repoOf(args && args.repoId)
        if (!repo) return { ok: false, error: tr('errRepoMissing'), reason: 'repo-missing' }
        return await fn(repo, args)
      }

      // 规则类 RPC 的 repo 解析：面板未激活仓库时（纯规则编辑场景）退回 repoName
      // 兜底对象（path 为 null → 仓库专属规则不可用，仅全局规则生效）
      const resolveRulesRepo = (args) => repoOf(args && args.repoId) || { name: (args && args.repoName) || 'default', path: null }

      // ============ 写操作 ============
      // 暂存/取消暂存：可逆的本地 index 操作（不写提交、不触网），由面板用户显式点击触发，
      // 不设确认弹窗（否则每次点 ＋ 都要确认，不可用）；仍写审计日志。
      async function opStage(repo, files) {
        // conflicted 也允许：对未合并路径执行 git add 正是「标记为已解决」的标准动作
        //（index 三阶段被合并成单一 stage 0），冲突出口的一半就靠它。
        const chk = await checkFilesInGroups(repo, files, ['unstaged', 'untracked', 'staged', 'conflicted'], 'errNotChanged')
        if (!chk.ok) return chk
        const r = await gitRunFiles(repo.path, ['add'], files, { maxBytes: 128 * 1024, timeoutMs: 60000 })
        if (r.code !== 0) return fail(fmt(tr('errAdd'), { e: (r.errText || r.text).slice(0, 300) }))
        return ok({ summary: fmt(tr('stagedN'), { n: files.length }) })
      }

      async function opUnstage(repo, files) {
        const chk = await checkFilesInGroups(repo, files, ['staged'], 'errNotStaged')
        if (!chk.ok) return chk
        const stagedInfo = new Map(chk.status.staged.map((f) => [f.path, f]))
        // rename/copy 的旧路径（orig）必须一并 reset，否则旧路径的删除仍留在 index，
        // 提交后会丢失该文件内容（与 opCommit 同一口径）
        const targets = []
        for (const f of files) {
          if (targets.indexOf(f) < 0) targets.push(f)
          const orig = stagedInfo.get(f).orig
          if (orig && targets.indexOf(orig) < 0) targets.push(orig)
        }
        const r = await gitRunFiles(repo.path, ['reset', '-q'], targets, { maxBytes: 128 * 1024, timeoutMs: 60000 })
        if (r.code !== 0) return fail(fmt(tr('errUnstage'), { e: (r.errText || r.text).slice(0, 300) }))
        return ok({ summary: fmt(tr('unstagedN'), { n: files.length }) })
      }

      // 提交：只处理已暂存（staged）文件，不再隐式 add/reset。
      // files 为空 = 全部 staged（当前唯一调用方 commit RPC 已拦截空数组，此为内部
      // 语义保留）；files 为 staged 子集时用 pathspec 部分提交。
      async function opCommit(repo, files, message) {
        const status = await repoStatus(repo)
        if (!status.ok) return fail(fmt(tr('errStatus'), { e: status.error }))
        // 未解决冲突先拦：git 自己会以 "Committing is not possible because you have unmerged
        // files" 拒绝（exit 128，实测），原文对用户不可操作；面板已有冲突分组，这里直接给出
        // 可执行文案。放在 stagedPaths 判空之前：有暂存内容、别处仍有未解决冲突时，冲突才是
        // 真正的原因。（「有冲突且暂存为空」这个组合到不了这里——commit RPC 层对空 files 先行
        // 返回 errNothingStaged，面板 UI 更早就把提交按钮禁掉了；RPC 层那句提示让用户去点 ＋，
        // 对冲突行而言恰好就是「标记为已解决」，不算误导。）
        if (status.conflicted.length > 0) return fail(fmt(tr('errCommitConflict'), { n: status.conflicted.length }))
        const stagedInfo = new Map(status.staged.map((f) => [f.path, f]))
        const stagedPaths = Array.from(stagedInfo.keys())
        if (stagedPaths.length === 0) return fail(tr('errNothingStaged'))
        const requested = files && files.length > 0 ? files : stagedPaths
        // pathspec 目标：rename/copy 的旧路径（orig）必须一并纳入，否则旧路径的删除会留在 index
        const targets = []
        for (const f of requested) {
          if (!stagedInfo.has(f)) return fail(fmt(tr('errNotStaged'), { f }))
          if (targets.indexOf(f) < 0) targets.push(f)
          const orig = stagedInfo.get(f).orig
          if (orig && targets.indexOf(orig) < 0) targets.push(orig)
        }
        const args = ['commit', '-F', '-']
        let specFile = null
        if (targets.length !== stagedPaths.length) {
          // 提交信息已占 stdin，部分提交的 pathspec 改落临时文件（失败回退 argv）
          specFile = await writePathspecFile(repo, targets)
          if (specFile) args.push('--pathspec-from-file=' + specFile, OPT_PATHSPEC_FILE_NUL)
          else args.push('--', ...targets)
        }
        try {
          // 提交信息走 stdin（-F -），避免 Windows 命令行 ~32K 上限与特殊字符问题
          const rc = await gitRun(repo.path, args, { stdinData: message, maxBytes: 256 * 1024, timeoutMs: 120000 })
          if (rc.code !== 0) return fail(fmt(tr('errCommit'), { e: (rc.errText || rc.text).slice(0, 400) }))
          return ok({ summary: fmt(tr('committedN'), { n: requested.length }), detail: (rc.text || '').trim().slice(0, 400) })
        } finally {
          // 临时 pathspec 文件用完即删（不存在时 force 语义下也算成功）
          if (specFile) await removeFileAnywhere(specFile)
        }
      }

      async function opPush(repo) {
        const r = await gitRun(repo.path, ['push'], { maxBytes: 256 * 1024, timeoutMs: 180000 })
        if (r.code !== 0) {
          // 失败后先分类：最没救的一种是「当前分支没有上游分支」——面板的推送有意不带 -u
          //（建跟踪是用户的决定），这种状态下重试多少次都一样，而 git 原文还会随语言变化。
          // ⚠ 只在**真的失败之后**才判上游：push.default=current 或 push.autoSetupRemote=true
          // 的仓库里，无上游的裸 push 是能成功的，提前拦截会把这类用户误伤。
          // 前缀标记 [push-no-upstream] 供 Client 识别。标记随 message 走（不是独立字段）：
          // Client 必须在文案被剥离**之前**认出这条失败，见 src/client.js 的 recordPushFail。
          // 与 errGenStopped 同一约定；两者都在 Client 侧剥掉，不进用户可见文案。
          //
          // ⚠ 判据必须同时确认「在分支上」：`rev-parse @{u}` 在**无上游**与**detached HEAD**
          // 下同样是非零（实测均为 128），单看它会把分离头指针也归成「没有上游」。而那种状态下
          // 不存在可填的 <branch>，面板给出的 `git push -u <remote> <branch>` 是条不可执行的
          // 建议（git 此时给的是 `git push origin HEAD:<name>`）。故只对「在分支上」下结论。
          const upR = await gitRun(repo.path, ['rev-parse', '-q', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { maxBytes: 4096, timeoutMs: 30000 })
          const hasUpstream = upR.code === 0 && !/^fatal:/.test(upR.errText) // 与 opPull 同款判定
          const headRefR = await gitRun(repo.path, ['symbolic-ref', '-q', 'HEAD'], { maxBytes: 4096, timeoutMs: 30000 })
          const headRef = headRefR.code === 0 ? (headRefR.text || '').trim() : ''
          if (!hasUpstream && /^refs\/heads\/.+/.test(headRef)) {
            const branch = headRef.slice('refs/heads/'.length)
            // remote 用配置里的真名（新建分支尚未 push 时 branch.<b>.remote 还没写，回落 origin），
            // 让建议是可以直接复制执行的那一条，而不是占位符
            const remoteR = await gitRun(repo.path, ['config', '--get', 'branch.' + branch + '.remote'], { maxBytes: 4096, timeoutMs: 30000 })
            const remote = remoteR.code === 0 ? (remoteR.text || '').trim() || 'origin' : 'origin'
            // 建议命令由 Host 一次性定稿（remote 取自实测配置，见上），并用信封的 details
            // 一并交给 Client：面板那边**不再自己拼** `git push -u origin <branch>`——那会在
            // remote 不是 origin 的仓库里给出一条与正文（用 {r} 渲染出真 remote）互相矛盾的命令。
            // reason 同理：让 Client 用结构化字段认出「这条失败是无上游」，而不是去匹配文案。
            const out = fail(fmt(tr('errPushNoUpstream'), { r: remote, b: branch }))
            out.reason = 'no-upstream'
            out.command = 'git push -u ' + remote + ' ' + branch
            return out
          }
          // 复制/展开「报错原文」要的是 git 自己的输出，而 message 是**给人看的那句话**。
          // 两者都要：正文用面板话术（带「提交已保留」这类结论），原文另放进 detail 字段
          //（toEnvelope 会把它搬进信封的 error.details.detail，Client 的 unwrapRpc 再摊平回
          //  res.detail，见 src/client.js 的 pushFail.raw）。只在确实有输出时带，
          // 免得界面多出一段空白的「报错原文」。
          const detail = (r.errText || r.text || '').trim().slice(0, 4000)
          const out = fail(fmt(tr('errPush'), { e: (r.errText || r.text).slice(0, 400) }))
          if (detail) out.detail = detail
          return out
        }
        return ok({ summary: tr('pushed'), detail: (r.text || '').trim().slice(0, 300) })
      }

      async function opPull(repo) {
        // 合并进行中（MERGE_HEAD 存在）时先拦住：此时 git merge 必报 "You have not
        // concluded your merge"，直接抛原文会把「上次冲突还没收拾」误读成新故障；
        // 面板已提供「中止合并」作为该状态的唯一出口。
        const pending = await gitRun(repo.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { maxBytes: 4096, timeoutMs: 30000 })
        if (pending.code === 0) return fail(tr('errMergePending'))
        const rf = await gitRun(repo.path, ['fetch', '--all', '--prune'], { maxBytes: 256 * 1024, timeoutMs: 180000 })
        if (rf.code !== 0) return fail(fmt(tr('errFetch'), { e: (rf.errText || rf.text).slice(0, 300) }))
        const upR = await gitRun(repo.path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { maxBytes: 4096, timeoutMs: 30000 })
        const target = upR.code === 0 && !/^fatal:/.test(upR.errText) ? (upR.text || '').trim() : null
        // 无上游（本地新建分支 / detached HEAD）：只 fetch 即成功——空参 merge 必然
        // 失败，会把已完成的 fetch 误报为整体 Pull 失败
        if (target === null) return ok({ summary: tr('fetched'), detail: (rf.text || '').trim().slice(0, 300) })
        const rm = await gitRun(repo.path, ['merge', '--no-edit', target], { maxBytes: 256 * 1024, timeoutMs: 120000 })
        if (rm.code !== 0) {
          // 冲突是 pull 最常见的失败形态，且工作区已被留在合并中间态：给出可操作提示
          //（解决后标记 / 中止合并），而不是只抛 git 原文让用户自己去命令行收拾。
          const u = await gitRun(repo.path, ['diff', '--name-only', '--diff-filter=U'], { maxBytes: 64 * 1024, timeoutMs: 30000 })
          const n = u.code === 0 ? (u.text || '').split('\n').filter(Boolean).length : 0
          if (n > 0) return fail(fmt(tr('errMergeConflict'), { n }))
          return fail(fmt(tr('errMerge'), { e: (rm.errText || rm.text).slice(0, 400) }))
        }
        return ok({ summary: tr('pulled'), detail: (rm.text || '').trim().slice(0, 300) })
      }

      async function opSwitch(repo, branch, create) {
        const name = String(branch || '').trim()
        // 额外拒绝会被 git 当作选项的 '-' 开头等形态（参数已数组化无注入面，这里是
        // 语义防护）；'..' / '.lock' / '@{' / 控制字符 / 首尾 '.'、'/' 为 git refname
        // 保留或非法形式；允许 Unicode（中文等）分支名
        if (name.length === 0 || name.length > 120 || name.startsWith('-') ||
          name.startsWith('.') || name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock') ||
          name.includes('..') || name.includes('@{') || name.includes('\\') ||
          /[\x00-\x1f\x7f ~^:?*[\]]/.test(name)) return fail(tr('errBadBranch'))
        const args = create ? ['switch', '-c', name] : ['switch', name]
        const r = await gitRun(repo.path, args, { maxBytes: 128 * 1024, timeoutMs: 120000 })
        if (r.code !== 0) return fail(fmt(tr('errSwitch'), { e: (r.errText || r.text).slice(0, 300) }))
        return ok({ summary: create ? fmt(tr('switchedCreate'), { b: name }) : fmt(tr('switched'), { b: name }), detail: (r.text || '').trim().slice(0, 300) })
      }

      async function opStashPush(repo, message) {
        const r = await gitRun(repo.path, ['stash', 'push', '-m', String(message || 'git-panel stash').slice(0, 200)], { maxBytes: 128 * 1024, timeoutMs: 120000 })
        if (r.code !== 0) return fail(fmt(tr('errStash'), { e: (r.errText || r.text).slice(0, 300) }))
        return ok({ summary: tr('stashed'), detail: (r.text || '').trim().slice(0, 300) })
      }

      async function opStashPop(repo, ref) {
        const args = ['stash', 'pop']
        // ref 仅接受 stash@{n} 或纯数字形态，防止任意参数被解释为 git 选项
        const refStr = ref === null || ref === undefined ? '' : String(ref)
        if (refStr !== '') {
          if (!/^(stash@\{\d+\}|\d+)$/.test(refStr)) return fail(tr('errBadRef'))
          args.push(refStr)
        }
        const r = await gitRun(repo.path, args, { maxBytes: 128 * 1024, timeoutMs: 120000 })
        if (r.code !== 0) return fail(fmt(tr('errStashPop'), { e: (r.errText || r.text).slice(0, 300) }))
        return ok({ summary: tr('stashPopped'), detail: (r.text || '').trim().slice(0, 300) })
      }

      async function opReset(repo, mode, expectHash) {
        // 目标提交存在性前置校验：`HEAD~1` 在只有首个提交的仓库里必然 fatal，而面板的
        // 入口是「取消上次提交」——那种仓库里推完失败再点它，用户等到的是一句原文报错。
        // 这里提前给出可理解的结论（exit 128 / "unknown revision" 对用户不可操作）。
        // ⚠ 只在 soft（撤销提交）路径跑：hard 走的是「更多操作 → Reset --hard」那条危险确认
        // 弹窗，没有这条提前结论的语义；对它多付一次 rev-parse 没有收益，还会在 HEAD~1 恰好
        // 不可解析时把真正的 git 失败原因换成一句不合场景的解释。
        if (mode !== 'hard') {
          const parentR = await gitRun(repo.path, ['rev-parse', '-q', '--verify', 'HEAD~1^{commit}'], { maxBytes: 4096, timeoutMs: 30000 })
          if (parentR.code !== 0) return fail(tr('errResetNoParent'))
        }
        // expectHash：撤回「提交成功但推送失败」的那个提交时，Client 把当时的 HEAD 短 hash
        // 一起传来。`reset` 只认相对引用 HEAD~1，而弹窗不阻塞面板操作——用户在这期间又提交
        // 一次的话，相对引用撤掉的就是**新提交**。对不上就拒绝，比事后打印「当前 HEAD」有用。
        if (expectHash) {
          const nowR = await gitRun(repo.path, ['rev-parse', '--short', 'HEAD'], { maxBytes: 4096, timeoutMs: 30000 })
          const now = nowR.code === 0 ? (nowR.text || '').trim() : ''
          if (now !== expectHash) return fail(fmt(tr('errResetMoved'), { cur: now || '(未知)', want: expectHash }))
        }
        const r = await gitRun(repo.path, ['reset', mode === 'hard' ? '--hard' : '--soft', 'HEAD~1'], { maxBytes: 128 * 1024, timeoutMs: 60000 })
        if (r.code !== 0) return fail(fmt(tr('errReset'), { e: (r.errText || r.text).slice(0, 300) }))
        return ok({ summary: fmt(tr('resetDone'), { m: mode }), detail: (r.text || '').trim().slice(0, 300) })
      }

      async function opClean(repo) {
        const r = await gitRun(repo.path, ['clean', '-fd'], { maxBytes: 256 * 1024, timeoutMs: 120000 })
        if (r.code !== 0) return fail(fmt(tr('errClean'), { e: (r.errText || r.text).slice(0, 300) }))
        return ok({ summary: tr('cleaned'), detail: (r.text || '').trim().slice(0, 300) })
      }

      // 「当前没有进行中的合并，无需中止 / 完成合并」的失败文案（action 区分两个出口的
      // 措辞）：这句话本身没错，但 rebase / cherry-pick / revert 进行中时用户多半正是从
      // 冲突分组点过来的——三者同样把 index 留在未合并状态、同样出现在冲突分组里，而收尾
      // 出口不在面板。把真实状态说出来，别让他对着「当前没有进行中的合并」发呆
      // （`git merge --abort` 在 rebase 下实测直接 fatal，所以这里只给出口指引，
      //   不做任何猜测性动作）。
      async function noMergeReason(repo, action) {
        const [rbR, cpR, rvR] = await Promise.all([
          gitRun(repo.path, ['rev-parse', '-q', '--verify', 'REBASE_HEAD'], { maxBytes: 4096, timeoutMs: 30000 }),
          gitRun(repo.path, ['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'], { maxBytes: 4096, timeoutMs: 30000 }),
          gitRun(repo.path, ['rev-parse', '-q', '--verify', 'REVERT_HEAD'], { maxBytes: 4096, timeoutMs: 30000 })
        ])
        const op = rbR.code === 0 ? 'rebase' : cpR.code === 0 ? 'cherry-pick' : rvR.code === 0 ? 'revert' : null
        if (op !== null) return fmt(tr('errOtherOpInProgress'), { op })
        return action === 'commit' ? tr('errNoMergeToCommit') : tr('errNoMergeInProgress')
      }

      // 中止进行中的合并（pull 冲突后的唯一整体出口）：--abort 会清掉 index 的未合并
      // 阶段并把工作区恢复到合并前，是「回到动手之前」的那一步。
      // 前置校验 MERGE_HEAD：它同时是 git 自己的前置条件，也让「误点」在无合并时快速
      // 失败而不是对工作区做任何事（没有合并时 git merge --abort 本身也会报错）。
      async function opMergeAbort(repo) {
        const head = await gitRun(repo.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { maxBytes: 4096, timeoutMs: 30000 })
        if (head.code !== 0) return fail(await noMergeReason(repo, 'abort'))
        const r = await gitRun(repo.path, ['merge', '--abort'], { maxBytes: 128 * 1024, timeoutMs: 120000 })
        if (r.code !== 0) return fail(fmt(tr('errMergeAbort'), { e: (r.errText || r.text).slice(0, 300) }))
        return ok({ summary: tr('mergeAborted'), detail: (r.text || '').trim().slice(0, 300) })
      }

      // 完成合并（合并的另一个收尾出口）：冲突已全部标记为已解决、但解决结果与 HEAD 一致
      // 时，index 里没有任何相对 HEAD 的差异，git status 于是完全为空——文件既不在冲突组也
      // 不在暂存组，面板的提交按钮（要求 staged 非空）永远点不下去，用户只剩「中止合并」这
      // 条丢工作的路。但 git 本身允许此时直接 `git commit`（提交信息取 .git/MERGE_MSG，即
      // 分支名合并摘要）来完成合并，这个 op 就是那条路。
      // 前置校验：MERGE_HEAD 存在（无合并时快速失败，不做任何事）+ 无未解决冲突（冲突未解决
      // 时该走「解决 → 标记为已解决」，而不是在这里提交一个半成品）。
      async function opMergeCommit(repo) {
        const head = await gitRun(repo.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { maxBytes: 4096, timeoutMs: 30000 })
        if (head.code !== 0) return fail(await noMergeReason(repo, 'commit'))
        const un = await gitRun(repo.path, ['diff', '--name-only', '--diff-filter=U'], { maxBytes: 64 * 1024, timeoutMs: 30000 })
        const n = un.code === 0 ? (un.text || '').split('\n').filter(Boolean).length : 0
        if (n > 0) return fail(fmt(tr('errCommitConflict'), { n }))
        // --no-edit：沿用 MERGE_MSG，不弹编辑器；失败原文照抛（如 pre-commit hook 拒绝）
        const r = await gitRun(repo.path, ['commit', '--no-edit'], { maxBytes: 256 * 1024, timeoutMs: 120000 })
        if (r.code !== 0) return fail(fmt(tr('errMergeCommit'), { e: (r.errText || r.text).slice(0, 400) }))
        // 提交后核对工作区：index 相对 HEAD 没有差异、而工作区仍有未暂存改动时，这些改动
        // 不在本次合并提交里。最常见的来源正是「解决冲突 → 标记为已解决 → 又取消了暂存」，
        // 此刻面板没有任何暂存内容，用户很容易以为那份解决结果已经进合并提交了——留在
        // 工作区不会丢数据，但必须说出来，否则他推出去的合并提交里没有自己刚解决的冲突。
        const dirty = await gitRun(repo.path, ['diff', '--name-only'], { maxBytes: 64 * 1024, timeoutMs: 30000 })
        const dirtyN = dirty.code === 0 ? (dirty.text || '').split('\n').filter(Boolean).length : 0
        const summary = dirtyN > 0 ? fmt(tr('mergeCommittedDirty'), { n: dirtyN }) : tr('mergeCommitted')
        return ok({ summary, detail: (r.text || '').trim().slice(0, 300) })
      }

      // 放弃更改（不可逆，直接执行，仅留审计）：
      //   staged    组 → git restore --staged --worktree（index + 工作区整体恢复到 HEAD）
      //   unstaged  组 → git checkout --（工作区恢复到 index，保留已暂存部分）
      //   untracked 组 → git clean -fd（删除未跟踪文件）
      async function opDiscard(repo, files, group) {
        const chk = await checkFilesInGroups(repo, files, [group], 'errNotChanged')
        if (!chk.ok) return chk
        const status = chk.status
        const run = (args) => gitRunFiles(repo.path, args, files, { maxBytes: 128 * 1024, timeoutMs: 60000 })
        if (group === 'staged') {
          // rename/copy 的旧路径（orig）必须一并恢复（与 opCommit 同一口径），
          // 否则新路径被删而旧路径的删除仍 staged，提交后两端内容同时丢失
          const stagedInfo = new Map(status.staged.map((f) => [f.path, f]))
          const targets = []
          for (const f of files) {
            if (targets.indexOf(f) < 0) targets.push(f)
            const orig = stagedInfo.get(f).orig
            if (orig && targets.indexOf(orig) < 0) targets.push(orig)
          }
          const runT = (args) => gitRunFiles(repo.path, args, targets, { maxBytes: 128 * 1024, timeoutMs: 60000 })
          const r = await runT(['restore', '--staged', '--worktree'])
          if (r.code === 0) return ok({ summary: fmt(tr('discardedN'), { n: files.length }) })
          // 仓库尚无提交（无 HEAD）时 restore --staged 无法解析 HEAD：
          // 回退 git rm -f（从 index 移除并删除工作区文件）
          const r2 = await runT(['rm', '-f'])
          if (r2.code !== 0) return fail(fmt(tr('errDiscard'), { e: (r2.errText || r2.text).slice(0, 300) }))
          return ok({ summary: fmt(tr('discardedN'), { n: files.length }) })
        }
        if (group === 'untracked') {
          // git clean 不支持 --pathspec-from-file（git 2.51 实测仍报 unknown option），
          // 不能走 gitRunFiles；用普通 argv pathspec，超长/超量时按批执行。
          const chunks = chunkPathspecs(files)
          for (const chunk of chunks) {
            const r = await gitRun(repo.path, ['clean', '-fd', '--'].concat(chunk), { maxBytes: 256 * 1024, timeoutMs: 120000 })
            if (r.code !== 0) return fail(fmt(tr('errDiscard'), { e: (r.errText || r.text).slice(0, 300) }))
          }
          return ok({ summary: fmt(tr('discardedN'), { n: files.length }) })
        }
        const r = await run(['checkout'])
        if (r.code !== 0) return fail(fmt(tr('errDiscard'), { e: (r.errText || r.text).slice(0, 300) }))
        return ok({ summary: fmt(tr('discardedN'), { n: files.length }) })
      }

      // ============ RPC（Client → Host） ============
      // 双形态注册：
      //   - 动态 Cordis 包：harness.handle(method, fn)（动态包运行器注入的内置件）
      //   - 文件态（npm 包 / web profile）：直接占用 webServer 的 /git-panel 前缀路由
      //     （见下方 registerHttpChannel；通道名不得为保留的 /api）
      const dynamicHarness = typeof harness !== 'undefined' ? harness : null
      const connection = ctx.get('connection')
      const webServer = ctx.get('webServer')
      const rpcHandlers = new Map()
      const registerRpc = (method, fn) => {
        if (dynamicHarness && typeof dynamicHarness.handle === 'function') {
          dynamicHarness.handle(method, async (args) => {
            try { return toEnvelope(await fn(args || {})) } catch (e) { return toEnvelope(fail(e && e.message ? e.message : String(e))) }
          })
          return
        }
        rpcHandlers.set(method, fn)
      }
      // 为什么不用 connection.rpc.handle(channel, handler)：
      // 该实现内部是 owner.effect(() => owner.webServer.register(route))，即要求
      // 「调用方 fiber 的 store 能解析出 webServer」。但 dsh-client-connection 的
      // 服务实例读 ctx 时，cordis 会给它一个 shadow 上下文（createShadow），其 fiber
      // 是 connection 插件自己的 fiber（store 为 connection/credentials/webRuntime），
      // 而不是本插件的 fiber；该 fiber 的 isolate 表里 webServer 键还与 store 的键不同源，
      // 于是 owner.webServer 的读取必然抛
      //   cannot get property "webServer" without inject
      // → 装载期整棵插件树被判 failed to load，dsh 直接启动失败。
      // （本插件 inject 里带 webServer 也救不了：被读的不是本插件的上下文。）
      // 因此这里直接占用 webServer 路由——这正是 connection 自身挂 /api 的做法
      // （dsh-client-connection 的 apply 在 ctx.inject(['webServer']) 里
      //   webCtx.effect(() => webCtx.webServer.register(route))），
      // 浏览器信任围栏与签名会话 cookie 校验仍复用 connection 服务自己的围栏方法
      // （0.2.x 的 requestRejection / 0.3.x 的 isTrustedRequest，见下方 rejectionOf），
      // 语义与通用 RPC 通道完全一致。
      function registerHttpChannel(channel, handler) {
        // 请求/响应信封与 dsh-client-connection 的 rpcFetchHandler 保持一致：
        // 入 {type:'client-request', rpcId, method, payload}，出 {type:'server-response', rpcId, result}。
        // 对参考实现（rpcFetchHandler + bridge）的有意差异，全部列在这里，改这块前先看：
        //   - 非 POST 答 405（参考实现在 fetch 层答 404）：围栏已在前面，不泄露端点存在性，
        //     405 对通用客户端更准确；
        //   - 413 附带 connection: close 并销毁请求（与 bridge 同款），避免继续收完剩余 body；
        //   - 入站体积上限 32MB（参考实现默认 300MB）：本通道只收小型 JSON 请求，图片等大
        //     payload 只在响应方向，无需 300MB 的内存缓冲上限；
        //   - 不实现 requestBodyMode 的 streaming 分支：本通道所有端点都是 buffered。
        // 保持一致的：围栏先行、content-type 必须 application/json、body 不是 JSON 答 400、
        // 信封不合法答 200 + 错误信封（而非 4xx 纯文本）。
        const MAX_BODY_BYTES = 32 * 1024 * 1024
        const endpointOf = (pathname) => {
          if (!pathname.startsWith(channel + '/')) return null
          const endpoint = pathname.slice(channel.length + 1)
          if (!endpoint) return null
          if (endpoint.split('/').some((s) => s === '' || s === '.' || s === '..' || !/^[A-Za-z0-9_$.-]+$/.test(s))) return null
          return endpoint
        }
        const sendJson = (res, status, body) => {
          const text = JSON.stringify(body)
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
          res.end(text)
        }
        // 信封层错误的 code 与 dsh-client-connection 的 gateway/bad-request 对齐
        // （业务层失败仍走 toEnvelope → bad-request）：客户端只读 message，
        // 这里保留 code 是为了出错日志能与 DSH 自身的 gateway 错误对得上。
        const envelopeError = (msg) => ({ ok: false, error: { code: 'gateway/bad-request', message: String(msg), details: { issues: [] } } })
        // 围栏判定：一律 fail closed——服务缺失、方法改名、实现抛错三种情况全部按
        // forbidden 处理。inject 已硬依赖 connection，所以"服务缺失"现实中不会发生；
        // 真正的风险是 DSH 内部 API 变更（本插件的通信层正是被 dsh-client-connection
        // 的一次变更逼着重写的）：那时若放行，/git-panel 会静默变成无鉴权端点，
        // 而这种降级不会有任何报错。宁可面板暂时用不了，也不能悄悄失去围栏。
        //
        // 版本适配（2026-12，DSH 0.3.0-rc.1）：连接库把这一步改名了。
        //   - 0.2.x：connection.requestRejection(req) 一步给出「来源 + 凭据」结论；
        //   - 0.3.x：只剩 isTrustedRequest(facts)（只判来源：Host/Origin/Sec-Fetch-Site）。
        //     凭据不必在这里再验一次：webServer 按路由 auth 的默认值 required 已经在
        //     进本 handler 之前通过了 connection 的 webserver/authorize，与官方 /api
        //     路由同一条路径（见 dsh-host-webserver 的 authPolicy/authorize）。
        //     旧版没有 isTrustedRequest 时仍走原分支，两个都不认识才 fail closed。
        // facts 的字段形状对齐 WebAuthRequest：isTrustedRequest 只读 headers，
        // 其余字段留给同签名的 admit() 语义，避免以后又被换名卡住。
        const fenceFactsOf = (req) => ({
          headers: req.headers,
          method: req.method,
          url: new URL(req.url || '/', 'http://localhost'),
          transport: 'http',
          socket: req.socket
        })
        const rejectionOf = (req) => {
          if (!connection) return 403
          try {
            if (typeof connection.requestRejection === 'function') return connection.requestRejection(req)
            if (typeof connection.isTrustedRequest === 'function') {
              return connection.isTrustedRequest(fenceFactsOf(req)) ? undefined : 403
            }
            return 403
          } catch (e) { return 403 }
        }
        return webServer.register({
          kind: 'prefix',
          path: channel,
          handler: async (req, res) => {
            // 围栏先行（顺序同 connection 自己挂 /api 的做法）：未认证请求不该从
            // 405 / 415 / 404 的差异里推断出这个端点存在。
            const rejection = rejectionOf(req)
            if (rejection !== undefined) {
              res.writeHead(rejection)
              res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
              return
            }
            if (req.method !== 'POST') { res.writeHead(405); res.end('method not allowed'); return }
            const endpoint = endpointOf(new URL(req.url || '/', 'http://localhost').pathname)
            if (endpoint === null) { res.writeHead(404); res.end('not found'); return }
            const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
            if (contentType !== 'application/json') { res.writeHead(415); res.end('content type must be application/json'); return }
            const tooLarge = () => {
              res.writeHead(413, { connection: 'close' })
              res.end('payload too large')
              req.destroy()
            }
            const declared = Number(req.headers['content-length'])
            if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) { tooLarge(); return }
            const chunks = []
            let size = 0
            try {
              for await (const chunk of req) {
                size += chunk.length
                if (size > MAX_BODY_BYTES) { tooLarge(); return }
                chunks.push(chunk)
              }
            } catch (e) { res.writeHead(400); res.end('body read failed'); return }
            let message
            try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch (e) { res.writeHead(400); res.end('body is not JSON'); return }
            // 信封不合法（缺 type/method/rpcId、method 与端点不符、body 不是对象）：与参考实现
            // 一样用 200 + 错误信封回答，rpcId 沿用客户端的值（非字符串则用 invalid-request，
            // 与 dsh-client-connection 的 INVALID_REQUEST_RPC_ID 同值）。
            // 浏览器端 rpc.call 对非 2xx 一律抛 transport failure，只有信封才能把"请求本身
            // 不合法"作为可读的业务错误交回调用方；rpcId 不是字符串时客户端本就无法配对本响应，
            // 也就没有必要为它凑一个 4xx。
            const rpcIdOk = !!message && typeof message.rpcId === 'string'
            const rpcId = rpcIdOk ? message.rpcId : 'invalid-request'
            if (!rpcIdOk || typeof message !== 'object' || Array.isArray(message) ||
              message.type !== 'client-request' || message.method !== endpoint) {
              sendJson(res, 200, { type: 'server-response', rpcId, result: envelopeError('invalid client-request message') })
              return
            }
            try {
              const result = await handler(endpoint, message.payload)
              sendJson(res, 200, { type: 'server-response', rpcId, result })
            } catch (e) {
              // 响应可能已经开始（客户端中途断开）：吞掉二次写入异常即可
              try { sendJson(res, 200, { type: 'server-response', rpcId, result: toEnvelope(fail(e && e.message ? e.message : String(e))) }) } catch (e2) { /* 连接已断 */ }
            }
          }
        })
      }
      if (!dynamicHarness && webServer && typeof webServer.register === 'function') {
        ctx.effect(() => registerHttpChannel('/git-panel', async (endpoint, payload) => {
          const fn = rpcHandlers.get(endpoint)
          if (!fn) return toEnvelope(fail('unknown method: ' + endpoint))
          try { return toEnvelope(await fn(payload || {})) } catch (e) { return toEnvelope(fail(e && e.message ? e.message : String(e))) }
        }), 'git-panel: /git-panel rpc channel')
      } else if (!dynamicHarness) {
        console.error('[git-panel] webServer 服务不可用，RPC 通道未注册（面板将无法与 Host 通信）')
      }
      // ---- 会话 / 扫描 ----
      registerRpc('setLocale', async (args) => {
        const prev = currentLocale
        const l = args && args.locale
        currentLocale = l === 'en' ? 'en' : 'zh'
        // 语言切换后同步默认规则文件（仅 pristine 时重写，见 ensureDefaultRules）
        if (currentLocale !== prev) { try { await ensureDefaultRules() } catch (e) { /* ignore */ } }
        return { ok: true, locale: currentLocale }
      })

      // 打开工作空间目录。不走平台 host.openPath（powershell Invoke-Item）：它对已打开的
      // 目录只激活既有窗口——旧窗口落在其他虚拟桌面/不可见状态时用户毫无感知，且后台进程
      // 经 ShellExecute 起的窗口没有前台权限。explorer.exe 显式开新窗口：新窗口总落在当前
      // 活动虚拟桌面，且由常驻交互态 shell 进程创建，能正常置前。
      //
      // ⚠ DSH 0.2.x 起 subprocess 的 Windows 落地改为 runner 进程经 CreateProcessW 直接
      // 创建目标：STARTUPINFO 带 STARTF_USESHOWWINDOW + SW_HIDE（隐藏初始窗口，见
      // dsh-win32-process 的 spawnCurrentTokenJobProcess）。explorer.exe 遵循该 show
      // state——直接 spawn 它，窗口会以隐藏状态创建出来：RPC 返回 ok、无报错、桌面上
      // 却什么都不出现，且每点一次就多攒一个看不见的 explorer 进程/窗口（0.2.0-rc.2
      // 实测如此）。改为经 cmd 的 start 间接拉起：ShellExecuteEx 用正常 show state
      // 创建 explorer 进程，窗口可见；仍保留 explorer.exe 的「每次点击开新窗口」语义
      //（start 直接开目录会激活既有窗口，那正是当初要避开的行为）。
      registerRpc('openInExplorer', async (args) => {
        const p = args && args.path
        if (!p || typeof p !== 'string') return fail('path required')
        await audit({ op: 'open-explorer', repo: p })
        let target
        try { target = await fs.resolve(p) } catch (e) { return fail(fmt(tr('errBadDir'), { p })) }
        let info = null
        try { info = await fs.stat(target) } catch (e) { /* ignore */ }
        if (!info || info.type !== 'directory') return fail(fmt(tr('errNotDir'), { p }))
        // fs.resolve 的返回是服务对象而非字符串，进进程参数前必须经 fs.processPath 摊平
        // （同 discoverRepos 的 rootNorm 处理），否则 child_process 报 options.cwd 类型错误
        const procPath = fs.processPath(target) || p
        // explorer.exe 委托给常驻 shell 后即刻退出，退出码语义不可靠（委托成功也可能非零），
        // 只把 spawn 级失败当作错误，不以退出码判定成败
        try {
          if (process.platform === 'win32') {
            // 空标题参数 "" 让 start 把后面的带引号路径当程序参数而非窗口标题
            await spawnRaw(['cmd.exe', '/d', '/s', '/c', 'start', '', 'explorer.exe', procPath], procPath, { timeoutMs: 15000 })
          } else {
            const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open'
            await spawnRaw([cmd, procPath], procPath, { timeoutMs: 15000 })
          }
        } catch (e) { return fail(e && e.message ? e.message : String(e)) }
        return ok()
      })

      registerRpc('scan', async (args) => {
        args = args || {}
        const root = args.root
        // 无 root 时不再回退 sandboxPolicy.workspaceRoot：在 dsh web 部署里那是
        // 进程启动目录（常见为 C:\Windows\System32），扫描它既慢（数千目录）又无意义，
        // 且其慢速响应晚到会与后续携带 root 的扫描竞态。改为快速失败，由面板
        // 跟随逻辑在就绪后携带明确 root 重试。
        if (!root) return fail(tr('errNoRoot'))
        // force=true（面板「重新扫描」按钮）绕过缓存全量重扫，是用户可见的兜底刷新
        const force = args.force === true
        await audit({ op: force ? 'scan-force' : 'scan', repo: root })
        await loadScanCache()
        const key = rootCacheKey(root)
        if (!force && scanCache.has(key)) {
          const hit = scanCache.get(key)
          // 空列表条目没有 .git 可校验，改为校验 root 目录本身仍存在（与
          // discoverRepos 的 errBadDir/errNotDir 同口径）——已删除的 root 不能
          // 「秒回空列表」，须丢弃条目回退全量扫描走报错路径
          let rootAlive = true
          if (hit.repos.length === 0) {
            rootAlive = false
            try {
              const t = await fs.resolve(hit.root)
              const st = await fs.stat(t)
              rootAlive = !!(st && st.type === 'directory')
            } catch (e) { /* root 已不存在 */ }
          }
          // 命中：先并行校验每条 repo 的 .git 仍存在（防显示已删仓库），再秒回缓存
          // 结果；后台静默重扫负责发现新增仓库（self-heal，差异在下次激活时生效）
          const valid = await validateCachedRepos(hit.repos)
          if (rootAlive && (hit.repos.length === 0 || valid.length > 0)) {
            currentRootKey = key
            activateRepos(valid)
            if (valid.length !== hit.repos.length) updateScanCache(hit.root, valid)
            backgroundRescan(root)
            await ensureDefaultRules()
            // 老规则目录（profile 化之前的位置）一次性补进本 profile：只加不覆盖，
            // 见 importLegacyRules。放在 ensureDefaultRules 之后——默认文件先建好，
            // 导入才有「目标是内置默认 → 用老那份替换」的判据。
            await importLegacyRules()
            return ok({ root: hit.root, count: valid.length, repos: valid, cached: true })
          }
          // 缓存条目整体失效（根目录被移走等）：丢弃该条目，回退全量扫描
          scanCache.delete(key)
          scheduleScanCacheSave()
        }
        // 发起扫描前同步置激活标志（与缓存命中路径一致），scanRepos 完成时据此
        // 守卫激活——期间用户切走则只更新缓存、不动 live 表
        currentRootKey = key
        const res = await scanRepos(root, key)
        await ensureDefaultRules()
        await importLegacyRules()
        return res
      })

      // ---- 状态与 diff 查询（只读） ----
      registerRpc('status', withRepo(async (repo) => {
        // 只读且高频（面板 4 秒轮询），不写审计，避免日志噪声海没写操作记录
        return await repoStatus(repo)
      }))

      registerRpc('fileDiff', withRepo(async (repo, args) => {
        if (!args || typeof args.path !== 'string') return fail(tr('errNoPath'))
        // 提交内单文件 diff：hash 通过格式校验即可（git 侧 `--` pathspec 已限定仓库内
        // 路径，与工作区 diff 同一暴露面，无需再比对当前变更集）
        if (args.group === 'commit') {
          const hash = String(args.hash || '').trim()
          if (!/^[0-9a-fA-F]{4,64}$/.test(hash)) return fail(tr('errBadHash'))
          await audit({ op: 'diff', repo: repo.path, file: args.path, group: 'commit', hash })
          return await fileDiff(repo, args.path, 'commit', hash, args.full === true)
        }
        // 与写操作同一标准：path 必须属于当前变更集的对应分组（纵深防御，
        // 防止任意 path 被当作 untracked 读取渲染到面板）
        const group = args.group === 'staged' ? 'staged' : args.group === 'untracked' ? 'untracked' : args.group === 'conflicted' ? 'conflicted' : 'unstaged'
        const chk = await checkFilesInGroups(repo, [args.path], [group], 'errNotChanged')
        if (!chk.ok) return chk
        await audit({ op: 'diff', repo: repo.path, file: args.path, group })
        return await fileDiff(repo, args.path, group, null, args.full === true)
      }))

      // 图片预览（diff 抽屉）：按 side（old/new）返回对应版本图片的 data URL。
      // 校验口径与 fileDiff 完全一致：commit 组 hash 格式校验（revspec 读对象的
      // 暴露面与 fileDiff 的 `--` pathspec 同类，见上方注释）；工作区组 path 必须
      // 属于当前变更集对应分组（checkFilesInGroups），rename 的旧版路径取服务端
      // status 的 orig（权威数据，不信任前端传参）。
      registerRpc('imageBlob', withRepo(async (repo, args) => {
        if (!args || typeof args.path !== 'string' || !args.path) return fail(tr('errNoPath'))
        const mime = imageMime(args.path)
        if (!mime) return fail(tr('imgNotImage'))
        const side = args.side === 'old' ? 'old' : 'new'
        if (args.group === 'commit') {
          const hash = String(args.hash || '').trim()
          if (!/^[0-9a-fA-F]{4,64}$/.test(hash)) return fail(tr('errBadHash'))
          const p = saneRepoPath(side === 'old' ? (args.orig || args.path) : args.path)
          if (!p) return fail(tr('errBadPath'))
          await audit({ op: 'image', repo: repo.path, file: args.path, group: 'commit', hash, side })
          return ok(await imageFromGit(repo, (side === 'old' ? hash + '^' : hash) + ':' + p, mime))
        }
        const group = args.group === 'staged' ? 'staged' : args.group === 'untracked' ? 'untracked' : args.group === 'conflicted' ? 'conflicted' : 'unstaged'
        const chk = await checkFilesInGroups(repo, [args.path], [group], 'errNotChanged')
        if (!chk.ok) return chk
        await audit({ op: 'image', repo: repo.path, file: args.path, group, side })
        if (side === 'old') {
          // 未跟踪文件没有旧版；冲突（未合并）路径在 index 里没有 stage 0，取不到旧版；
          // 旧版按组取 index（unstaged）或 HEAD（staged），rename 旧路径以服务端 status 记录为准
          if (group === 'untracked' || group === 'conflicted') return ok({ image: null })
          const entry = chk.status[group].find((f) => f.path === args.path)
          const oldPath = saneRepoPath(entry && entry.orig ? entry.orig : args.path)
          if (!oldPath) return ok({ image: null })
          return ok(await imageFromGit(repo, (group === 'staged' ? 'HEAD:' : ':') + oldPath, mime))
        }
        if (group === 'staged') {
          const p = saneRepoPath(args.path)
          if (!p) return ok({ image: null })
          return ok(await imageFromGit(repo, ':' + p, mime))
        }
        return ok(await imageFromWorktree(repo, args.path, mime))
      }))

      // ---- AI 生成提交信息 ----
      // 任务 id：优先沿用 Client 传的 clientGenId，让「Client 先乐观生成 id、准备 diff 期间
      // 就能发 generateCancel」这条路径指向同一个任务（否则两边 id 不同，提前点停止会落空）。
      // 但绝不能信外部输入：只接受 gen- 前缀 + 字母数字连字符、长度受限的形态，否则自己生成。
      function genIdFrom(value) {
        const s = typeof value === 'string' ? value : ''
        return /^gen-[A-Za-z0-9-]{1,48}$/.test(s) ? s : 'gen-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
      }

      registerRpc('generate', withRepo(async (repo, args) => {
        // files 允许为空数组：= 按全部未暂存改动生成（Client 仅在无暂存文件时才发它，
        // 「暂存即选择」在暂存区为空时让位给工作区全量改动）。非数组仍是参数错误；
        // 目标解析与 diff 组装都在 prepareGenerate 内按 status 走，这里不预判三组是否为空。
        if (!args || !Array.isArray(args.files)) return fail(tr('errGenerateNoFiles'))
        await audit({ op: 'generate', repo: repo.path, files: args.files.length, mode: args.files.length > 0 ? 'given' : 'worktree-all' })
        // 任务先落地再读 diff：prepareGenerate 期间用户就能终止（它逐文件检查 task.aborted）。
        // Client 拿到 genId 之前会**乐观地**用自己的 genId 调 generateCancel —— 见 client.js
        // 的 doGenerate / genIdRef 注释，两侧必须同时改，否则「提前点停止」会落在空处。
        const genId = genIdFrom(args.clientGenId)
        const task = { genId, text: '', done: false, error: '', aborted: false, ac: null, ruleSource: '', provider: '', model: '', captureUsage: false, usage: null }
        // 用量捕获开关：生成发起时读一次盘（热切换对在途任务不追溯——本次任务按发起
        // 时的状态记账），关闭时消费循环不捕获、poll 的 usage 恒 null。
        task.captureUsage = await loadGenUsageEnabled().catch(() => false)
        genTasks.set(genId, task)
        const prep = await prepareGenerate(task, repo, args.files.map(String))
        if (!prep.ok) {
          // 准备阶段终止/失败：任务不再需要，直接摘掉（此时 runGenerate 还没启动）
          genTasks.delete(genId)
          return prep
        }
        task.ruleSource = prep.rules.source
        task.provider = prep.sel.provider
        task.model = prep.sel.model
        runGenerate(genId, prep)
        return ok({ genId })
      }))

      registerRpc('generatePoll', async (args) => {
        const genId = args && args.genId ? String(args.genId) : ''
        const task = genTasks.get(genId)
        if (!task) return fail(tr('errGenMissing'))
        const out = ok({ text: liveCleanFence(task.text), done: task.done, error: task.error, aborted: !!task.aborted, ruleSource: task.ruleSource, provider: task.provider, model: task.model, usage: (task.captureUsage ? task.usage : null) || null })
        if (task.done) genTasks.delete(genId)
        return out
      })

      // 终止生成：RPC 是请求-响应通道，Client 无法直接把 AbortSignal 递进来，
      // 所以由 Client 显式调用本方法，Host 侧 abort 对应任务的 controller。
      // 不用 withRepo：终止动作只认 genId，仓库被移除/切换后仍应能停掉在跑的任务。
      // 幂等且「晚了也不算错」：任务已完成（map 里已删）时返回 cancelled:false，
      // Client 据此提示「已完成，未中断」而不是报错。
      registerRpc('generateCancel', async (args) => {
        const genId = args && args.genId ? String(args.genId) : ''
        const task = genTasks.get(genId)
        if (!task) return ok({ cancelled: false })
        // 已经收尾（成功/失败/已终止）的任务：如实回答「没中止到」。
        // Client 据此提示「生成已完成，未中断」；顺带在这里回收，避免它挂到 60s 定时器才消失。
        if (task.done) { genTasks.delete(genId); return ok({ cancelled: false }) }
        // 还没收尾：置标志 + abort。
        // ⚠ 顺序：必须先置 task.aborted 再 abort()——abort 可能同步 settled，顺序反了会把主动终止误判成失败。
        // ⚠ **这里不 delete**：任务可能尚未跑到 runGenerate 的赋值点（generate 的 prepareGenerate
        // 期间，甚至刚 set 进表还没走到 await），删掉会让随后 assign 进 ac 的 abort 监听彻底失效、
        // 生成照跑，而且此后 generatePoll 只会回「任务不存在」。回收统一交给客户端那次读到
        // aborted 的 generatePoll（与正常完成同一条路径），没人来读则由 runGenerate finally 的
        // 60s 定时器兜底。
        task.aborted = true
        const ac = task.ac
        if (ac) {
          try { ac.abort() } catch (e) { /* adapter 已收尾时 abort 无害 */ }
          task.ac = null
        }
        // 立即把已产出内容落成终态：Client 以 aborted 为终态判据，读到的必须是收尾后的文本
        // （runGenerate 稍后还会写一次同样的值，重复写入无害——文本只增不减）。
        task.text = finalCleanFence(task.text || '')
        task.done = true
        task.error = ''
        // 审计**不 await**：audit 是串行链（auditChain.then(...)），排在它前面的可能是
        // generate 那条「120KB diff 预算」的重活，await 会把「点停止→真正中断」拖后。
        // 终止路径要的是立刻返回，审计照常排队落盘。
        audit({ op: 'generate-cancel', genId })
        return ok({ cancelled: true })
      })

      registerRpc('genModelGet', async () => {
        const configured = await loadGenModelConfig().catch(() => null)
        const effective = await modelSelection().catch(() => null)
        // 会话默认模型（不含生成模型配置）——弹窗「跟随当前会话模型」右侧展示用
        const sessionDefault = await modelSelection(true).catch(() => null)
        return ok({ configured, effective, sessionDefault })
      })

      registerRpc('genModelSet', async (args) => {
        args = args || {}
        if (args.configured === null) return await saveGenModelConfig(null)
        const provider = String(args.provider || '').trim()
        const model = String(args.model || '').trim()
        if (!provider || !model) return fail(tr('errGenModelInvalid'))
        const effort = args.reasoningEffort === 'off' || args.reasoningEffort === 'high' || args.reasoningEffort === 'max' ? args.reasoningEffort : null
        return await saveGenModelConfig({ provider, model, reasoningEffort: effort })
      })

      // ---- 生成用量账（开关 + 账本读取）----
      // genUsageGet：开关态 + 汇总（calls/input/output/total + days/models 分布，
      // 形状对齐 zcode 口径，供任何统计工具直接合并）。genUsageSet：开/关——开启后
      // 新发生的生成开始累计，关闭后停止写新行，历史账本保留且仍可读。
      registerRpc('genUsageGet', async () => {
        const enabled = await loadGenUsageEnabled().catch(() => false)
        const data = await genUsageData().catch(() => null)
        return ok(Object.assign({ enabled }, summarizeGenUsage(data)))
      })
      registerRpc('genUsageSet', async (args) => {
        args = args || {}
        return await saveGenUsageEnabled(args.enabled === true)
      })

      registerRpc('models', async () => {
        if (!llm || typeof llm.listProviders !== 'function') return fail(tr('errNoLlm'))
        try {
          const providers = llm.listProviders() || []
          const out = []
          for (const p of providers) {
            try {
              const models = await llm.listModels(p.id)
              if (models && models.length > 0) out.push({ provider: p.id, models: models.map((m) => ({ id: m.id, maxTokens: Number.isSafeInteger(m.maxTokens) ? m.maxTokens : null })) })
            } catch (e) { /* 单个 provider 失败跳过 */ }
          }
          return ok({ providers: out })
        } catch (e) { return fail(e && e.message ? e.message : String(e)) }
      })

      // ---- 规则读写 ----
      // repoRulePath：实际读到的仓库专属文件（可能来自共享目录的老规则文件）；
      // repoRuleSavePath：保存目标（新文件落本 profile 目录，已有文件就地覆写）。
      // 两者不同时编辑器会同时显示，避免「改的到底是哪份」说不清。
      registerRpc('rulesGet', async (args) => {
        const repo = resolveRulesRepo(args)
        const defPath = await rulesFilePath(repo, 'global')
        const rr = await readRepoRules(repo)
        let defYaml = null
        for (const cand of await rulePathCandidates(defPath)) {
          const txt = await fsReadText(cand)
          if (txt !== null) { defYaml = txt; break }
        }
        defYaml = defYaml || emitRulesYaml(builtinRules())
        const effective = await loadEffectiveRules(repo)
        const ruleScope = await getRuleScopePref(repo)
        const savePath = await resolveRuleSaveTarget(rr.newPath)
        return ok({
          defaultYaml: defYaml, defaultPath: defPath, repoYaml: rr.txt, repoPath: rr.newPath,
          repoRulePath: rr.path, repoRuleSavePath: savePath, repoRuleExists: rr.txt !== null, ruleScope, effective
        })
      })

      registerRpc('rulesSave', async (args) => {
        const repo = resolveRulesRepo(args)
        const scope = args && args.scope === 'repo' ? 'repo' : 'global'
        if (!args || typeof args.yaml !== 'string') return fail(tr('errNoYaml'))
        const parsed = parseRulesYaml(args.yaml)
        const err = validateRules(parsed)
        if (err) return fail(fmt(tr('errRules'), { e: err }))
        // 保存目标与读取顺序一致：读到共享目录的老文件就写回那份，不产生影子副本
        const path = await resolveRuleSaveTarget(await rulesFilePath(repo, scope))
        const okW = await writeTextAnywhere(path, emitRulesYaml({ system_prompt: parsed.system_prompt, user_context: parsed.user_context }))
        if (!okW) return fail(fmt(tr('errRulesWrite'), { p: path }))
        // 保存仓库专属规则即视为选择该来源（与旧版「文件存在即生效」的语义一致）
        if (scope === 'repo') await setRuleScopePref(repo, 'repo')
        await audit({ op: 'rules-save', repo: repo.name, scope, path })
        return ok({ summary: fmt(tr('rulesSaved'), { p: path }) })
      })

      registerRpc('rulesReset', async (args) => {
        const repo = resolveRulesRepo(args)
        const scope = args && args.scope === 'repo' ? 'repo' : 'global'
        if (scope === 'repo') {
          // 重置仓库专属 = 删除仓库规则文件并显式回退全局（旧版是把内置默认写进
          // 仓库文件，导致全局规则对该仓库永远无法生效）。旧版纯名字文件可能被
          // 同名仓库共享，不动它——ruleScope='global' 已保证它不再被生效逻辑选中。
          // 两个候选目录都要删：共享目录里那份老规则若不删，重置后读取回退仍会读到它，
          // 用户会以为重置没生效。
          const logical = await rulesFilePath(repo, 'repo')
          const targets = await rulePathCandidates(logical)
          for (const p of targets) {
            if ((await fsReadText(p)) === null) continue
            await removeFileAnywhere(p)
          }
          await setRuleScopePref(repo, 'global')
          await audit({ op: 'rules-reset', repo: repo.name, scope, path: targets.join('|') })
          return ok({ summary: tr('rulesResetRepo') })
        }
        const path = await resolveRuleSaveTarget(await rulesFilePath(repo, 'global'))
        const yaml = emitRulesYaml(builtinRules())
        const okW = await writeTextAnywhere(path, yaml)
        if (!okW) return fail(fmt(tr('errRulesWrite'), { p: path }))
        await audit({ op: 'rules-reset', repo: repo.name, scope, path })
        return ok({ summary: tr('rulesReset'), yaml })
      })

      // 切换当前仓库的生效规则来源。切到仓库专属时文件不存在则以当前生效规则为底
      // 创建（继承全局内容，便于直接编辑）；切回全局只改偏好、保留仓库文件不删，
      // 之后可随时再切回。
      registerRpc('rulesSetScope', withRepo(async (repo, args) => {
        const scope = args && args.scope === 'repo' ? 'repo' : 'global'
        if (scope === 'repo') {
          const cur = await readRepoRules(repo)
          if (cur.txt === null) {
            const eff = await loadEffectiveRules(repo)
            // 新建文件落本 profile 目录（resolveRuleSaveTarget 在两个候选都不存在时返回它）
            const target = await resolveRuleSaveTarget(cur.newPath)
            const okW = await writeTextAnywhere(target, emitRulesYaml({ system_prompt: eff.system_prompt, user_context: eff.user_context }))
            if (!okW) return fail(fmt(tr('errRulesWrite'), { p: target }))
          }
        }
        await setRuleScopePref(repo, scope)
        await audit({ op: 'rules-scope', repo: repo.path, scope })
        const rr = await readRepoRules(repo)
        const effective = await loadEffectiveRules(repo)
        const savePath = await resolveRuleSaveTarget(rr.newPath)
        return ok({
          summary: tr(scope === 'repo' ? 'rulesScopeRepo' : 'rulesScopeGlobal'),
          ruleScope: scope, repoYaml: rr.txt, repoPath: rr.newPath,
          repoRulePath: rr.path, repoRuleSavePath: savePath, repoRuleExists: rr.txt !== null, effective
        })
      }))

      // 平台分支（与 openInExplorer 同法）：Windows clip / macOS pbcopy / Linux xclip→xsel
      async function clipWrite(text) {
        if (process.platform === 'win32') {
          await spawnRaw(['cmd.exe', '/d', '/s', '/c', 'clip'], '.', { stdinData: text, timeoutMs: 15000 })
        } else if (process.platform === 'darwin') {
          await spawnRaw(['pbcopy'], '.', { stdinData: text, timeoutMs: 15000 })
        } else {
          let copied = false
          try { copied = (await spawnRaw(['xclip', '-selection', 'clipboard'], '.', { stdinData: text, timeoutMs: 15000 })).code === 0 } catch (e) { /* xclip 不在 PATH，试 xsel */ }
          if (!copied) await spawnRaw(['xsel', '--clipboard', '--input'], '.', { stdinData: text, timeoutMs: 15000 })
        }
      }

      registerRpc('rulesCopy', async (args) => {
        const repo = resolveRulesRepo(args)
        const effective = await loadEffectiveRules(repo)
        const yaml = emitRulesYaml({ system_prompt: effective.system_prompt, user_context: effective.user_context })
        try {
          await clipWrite(yaml)
          return ok({ summary: tr('copied') })
        } catch (e) { return fail(fmt(tr('errCopy'), { e: e && e.message ? e.message : String(e) })) }
      })

      // 通用剪贴板写入（面板「复制错误」等按钮用）。与 rulesCopy 共用同一个平台分支实现，
      // 行为一致；不走 browser navigator.clipboard，避免依赖浏览器权限与安全上下文。
      // 体积上限 256KB：只用来放错误原文/摘要，给个上限免得被当成任意文件传输通道。
      registerRpc('clipSetText', async (args) => {
        const text = args && args.text !== undefined && args.text !== null ? String(args.text) : ''
        if (!text) return fail(tr('errCopyEmpty'))
        if (text.length > 256 * 1024) return fail(tr('errCopyTooLong'))
        try {
          await clipWrite(text)
          return ok({ summary: tr('copied') })
        } catch (e) { return fail(fmt(tr('errCopy'), { e: e && e.message ? e.message : String(e) })) }
      })

      // ---- git 写操作 ----
      registerRpc('stage', withRepo(async (repo, args) => {
        const files = ((args && args.files) || []).map(String).filter(Boolean)
        if (files.length === 0) return fail(tr('errNoFilesStage'))
        await audit({ op: 'stage', repo: repo.path, files: files.length })
        return await opStage(repo, files)
      }))

      registerRpc('unstage', withRepo(async (repo, args) => {
        const files = ((args && args.files) || []).map(String).filter(Boolean)
        if (files.length === 0) return fail(tr('errNoFilesUnstage'))
        await audit({ op: 'unstage', repo: repo.path, files: files.length })
        return await opUnstage(repo, files)
      }))

      registerRpc('discard', withRepo(async (repo, args) => {
        const files = ((args && args.files) || []).map(String).filter(Boolean)
        if (files.length === 0) return fail(tr('errNoFilesDiscard'))
        // 注意：这里**有意**不认 'conflicted'（未合并路径对 --ours/--theirs 是歧义，放弃入口
        // 统一收敛到「中止合并」）。它被归一化成 'unstaged' 后，checkFilesInGroups 又会因为
        // 冲突文件已从 unstaged 分组移除而拒绝——两道口径共同保证手工构造的 RPC 也放弃不了
        // 未合并文件。勿“顺手”把 conflicted 加进这个三元链。
        const group = args && args.group === 'staged' ? 'staged' : args && args.group === 'untracked' ? 'untracked' : 'unstaged'
        await audit({ op: 'discard', repo: repo.path, group, files: files.length })
        return await opDiscard(repo, files, group)
      }))

      registerRpc('commit', withRepo(async (repo, args) => {
        const files = (args && args.files) || []
        const message = String((args && args.message) || '').trim().slice(0, 64 * 1024)
        if (!message) return fail(tr('errNoMessage'))
        if (files.length === 0) return fail(tr('errNothingStaged'))
        return await runWriteOp('git.commit', repo, () => opCommit(repo, files, message), { files: files.length })
      }))

      registerRpc('push', withRepo((repo) => runWriteOp('git.push', repo, () => opPush(repo))))

      registerRpc('pull', withRepo((repo) => runWriteOp('git.pull', repo, () => opPull(repo))))

      // ---- 分支 / stash / 历史查询与操作 ----
      registerRpc('branches', withRepo(async (repo) => {
        const r = await gitRun(repo.path, ['for-each-ref', '--format=%(refname:short)%00%(HEAD)%00%(objectname:short)%00%(upstream:short)', 'refs/heads'], { maxBytes: 512 * 1024, timeoutMs: 30000 })
        if (r.code !== 0) return fail(fmt(tr('errBranches'), { e: (r.errText || r.text).slice(0, 200) }))
        const branches = []
        let current = null
        for (const line of (r.text || '').split('\n')) {
          if (!line) continue
          const parts = line.split('\u0000')
          if (parts.length < 3) continue
          const isCurrent = parts[1] === '*'
          branches.push({ name: parts[0], current: isCurrent, hash: parts[2], upstream: parts[3] || null })
          if (isCurrent) current = parts[0]
        }
        return ok({ current, branches })
      }))

      registerRpc('switchBranch', withRepo(async (repo, args) => {
        const branch = String((args && args.branch) || '').trim()
        const create = !!(args && args.create)
        if (!branch) return fail(tr('errNoBranchName'))
        return await runWriteOp('git.switch', repo, () => opSwitch(repo, branch, create))
      }))

      registerRpc('stashList', withRepo(async (repo) => {
        const r = await gitRun(repo.path, ['stash', 'list', '--format=%gd%00%H%00%s'], { maxBytes: 512 * 1024, timeoutMs: 30000 })
        if (r.code !== 0) return fail(fmt(tr('errStashList'), { e: (r.errText || r.text).slice(0, 200) }))
        const stashes = []
        for (const line of (r.text || '').split('\n')) {
          if (!line) continue
          const parts = line.split('\u0000')
          if (parts.length >= 3) stashes.push({ ref: parts[0], hash: parts[1], message: parts.slice(2).join('') })
        }
        return ok({ stashes })
      }))

      registerRpc('stashPush', withRepo((repo, args) => runWriteOp('git.stash', repo, () => opStashPush(repo, args && args.message))))

      registerRpc('stashPop', withRepo((repo, args) => runWriteOp('git.stash-pop', repo, () => opStashPop(repo, args && args.ref))))

      registerRpc('reset', withRepo(async (repo, args) => {
        const mode = args && args.mode === 'hard' ? 'hard' : 'soft'
        // expectHash 只接受短 hash 形态的输入（面板 status.headShort 回传的就是那个），
        // 不做任何猜测性解析：拿不到就退化成老行为（不校验）。
        const expectHash = args && typeof args.expectHash === 'string' && /^[0-9a-f]{4,40}$/i.test(args.expectHash.trim()) ? args.expectHash.trim() : ''
        return await runWriteOp('git.reset', repo, () => opReset(repo, mode, expectHash))
      }))

      registerRpc('clean', withRepo((repo) => runWriteOp('git.clean', repo, () => opClean(repo))))

      // 中止合并：pull 冲突后恢复工作区的出口（对应 opMergeAbort 的 MERGE_HEAD 前置校验）
      registerRpc('mergeAbort', withRepo((repo) => runWriteOp('git.merge-abort', repo, () => opMergeAbort(repo))))

      // 完成合并：冲突已全部标记、但解决结果与 HEAD 一致（无暂存差异）时的收尾出口
      //（对应 opMergeCommit 的两道前置校验）
      registerRpc('mergeCommit', withRepo((repo) => runWriteOp('git.merge-commit', repo, () => opMergeCommit(repo))))

      registerRpc('log', withRepo(async (repo, args) => {
        // 分页读取：--topo-order + --skip/-n，供前端按滚动条动态加载（--graph 不支持 --skip）
        const skip = Math.max(0, Number(args && args.skip) || 0)
        const limit = Math.min(500, Math.max(20, Number(args && args.limit) || 200))
        // ref 范围对齐 VS Code SCM Graph 的默认 'auto' 过滤：只画「当前分支 + 其上游」可达的提交，
        // 不用 --all——那会把 backup/* 备份分支之类的旁支整条画出来（rebase 改写 message / 强推后
        // 备份分支还指着旧链，图上就是第二条线，且线上是改写前的旧提交信息）。view='all' 保留全景入口。
        // --decorate=full 让 %D 输出完整 refname（refs/heads/、refs/remotes/、refs/tags/），
        // 供前端按前缀精确分类：本地分支名可以含斜杠（如 backup/pre-msg-rewrite），
        // 不能按「名字带斜杠 = 远程分支」猜（VS Code _resolveHistoryItemRefs 同策略）。
        const view = args && args.view === 'all' ? 'all' : 'auto'
        let revArgs
        if (view === 'all') {
          revArgs = ['--all']
        } else {
          const [headR, upR] = await Promise.all([
            gitRun(repo.path, ['rev-parse', '-q', '--verify', 'HEAD'], { maxBytes: 4096, timeoutMs: 30000 }),
            gitRun(repo.path, ['rev-parse', '-q', '--verify', '@{u}'], { maxBytes: 4096, timeoutMs: 30000 })
          ])
          const revs = []
          for (const rr of [headR, upR]) {
            if (rr.code !== 0) continue
            const h = (rr.text || '').trim()
            if (h && revs.indexOf(h) < 0) revs.push(h)
          }
          // 仓库还没有任何提交（unborn HEAD 且无上游）：给空历史而不是 fatal 报错
          if (revs.length === 0) return ok({ entries: [], skip, hasMore: false, view })
          revArgs = revs
        }
        const r = await gitRun(repo.path, ['log', ...revArgs, '--topo-order', '--date=iso-strict', '--decorate=full', '--format=%x1e%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%D%x1f%P', '--skip', String(skip), '-n', String(limit)], { maxBytes: 4 * 1024 * 1024, timeoutMs: 60000 })
        if (r.code !== 0) return fail(fmt(tr('errLog'), { e: (r.errText || r.text).slice(0, 200) }))
        const entries = []
        for (const line of (r.text || '').split('\n')) {
          const mark = line.indexOf('\u001e')
          if (mark < 0) {
            if (line.trim() !== '') entries.push({ hash: '', short: '', author: '', date: '', subject: line.trim(), refs: '', parents: [] })
            continue
          }
          const fields = line.slice(mark + 1).split('\u001f')
          entries.push({ hash: fields[0] || '', short: fields[1] || '', author: fields[2] || '', date: fields[3] || '', subject: fields[4] || '', refs: (fields[5] || '').trim(), parents: (fields[6] || '').split(' ').filter(Boolean) })
        }
        return ok({ entries, skip, hasMore: entries.length === limit, view })
      }))

      registerRpc('commitDetail', withRepo(async (repo, args) => {
        const hash = String((args && args.hash) || '').trim()
        if (!/^[0-9a-fA-F]{4,64}$/.test(hash)) return fail(tr('errBadHash'))
        // message 与 stat 分开取：原先对单次 show 输出按 4000 字符硬切，
        // message 短时会把 diffstat 切进 message、长时会切断行
        const [msgR, show, meta] = await Promise.all([
          gitRun(repo.path, ['log', '-1', '--format=%B', hash], { maxBytes: 256 * 1024, timeoutMs: 30000 }),
          gitRun(repo.path, ['show', '--stat', '--format=', hash], { maxBytes: 512 * 1024, timeoutMs: 60000 }),
          gitRun(repo.path, ['log', '-1', '--format=%an%x1f%ae%x1f%ad%x1f%s', '--date=iso-strict', hash], { maxBytes: 16384, timeoutMs: 30000 })
        ])
        if (show.code !== 0) return fail(fmt(tr('errCommitDetail'), { e: (show.errText || show.text).slice(0, 200) }))
        const mf = (meta.text || '').trim().split('\u001f')
        return ok({ message: (msgR.text || '').trim().slice(0, 4000), author: mf[0] || '', email: mf[1] || '', date: mf[2] || '', subject: mf[3] || '', stat: (show.text || '').trim().slice(0, 12000) })
      }))

      // 提交的变更文件列表（历史行内展开用）：结构化 [{status, path, oldPath, adds, dels}]
      // - name-status（-z NUL 分隔）为顺序来源：普通记录 "状态\0路径\0"，
      //   重命名/复制 "R100\0旧路径\0新路径\0"
      // - numstat 提供每文件增删行数：普通 "adds\tdels\t路径\0"（二进制为 "-\t-\t"），
      //   重命名 "adds\tdels\t\0旧路径\0新路径\0"（路径段为空 + 两个 NUL 路径）
      // - --root 使根提交（无父）也能列出全部新增；-M 开启重命名检测
      // - 合并提交默认输出为空（无 combined 差异），前端显示「无文件变更」
      registerRpc('commitFiles', withRepo(async (repo, args) => {
        const hash = String((args && args.hash) || '').trim()
        if (!/^[0-9a-fA-F]{4,64}$/.test(hash)) return fail(tr('errBadHash'))
        const [ns, num] = await Promise.all([
          gitRun(repo.path, ['diff-tree', '--root', '--no-commit-id', '-r', '-M', '-z', '--name-status', hash], { maxBytes: 2 * 1024 * 1024, timeoutMs: 60000 }),
          gitRun(repo.path, ['diff-tree', '--root', '--no-commit-id', '-r', '-M', '-z', '--numstat', hash], { maxBytes: 2 * 1024 * 1024, timeoutMs: 60000 })
        ])
        if (ns.code !== 0) return fail(fmt(tr('errCommitFiles'), { e: (ns.errText || ns.text).slice(0, 200) }))
        const stats = new Map()
        if (num.code === 0) {
          const toks = String(num.text || '').split('\0')
          for (let i = 0; i < toks.length; i++) {
            const m = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(toks[i])
            if (!m) continue
            const adds = m[1] === '-' ? null : Number(m[1])
            const dels = m[2] === '-' ? null : Number(m[2])
            if (m[3] === '' && toks[i + 1] != null && toks[i + 2] != null) {
              stats.set(toks[i + 2], { adds, dels }) // 重命名：键为新路径
              i += 2
            } else stats.set(m[3], { adds, dels })
          }
        }
        const files = []
        const toks = String(ns.text || '').split('\0')
        for (let i = 0; i < toks.length; i++) {
          const st = toks[i]
          if (!st) continue
          const letter = st[0]
          const isRen = letter === 'R' || letter === 'C'
          const p1 = toks[i + 1]
          if (p1 == null) break
          if (isRen) {
            const p2 = toks[i + 2]
            if (p2 == null) break
            const s = stats.get(p2) || {}
            files.push({ status: letter, path: p2, oldPath: p1, adds: s.adds, dels: s.dels })
            i += 2
          } else {
            const s = stats.get(p1) || {}
            files.push({ status: letter, path: p1, oldPath: '', adds: s.adds, dels: s.dels })
            i += 1
          }
        }
        return ok({ files })
      }))

      console.log('[git-panel] Host 已就绪')
    }
  }
}
