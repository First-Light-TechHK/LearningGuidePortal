# Native i18n

UI/static text 放在 `en-GB.json` 和 `zh-CN.json`，路由使用 `/[locale]/...`。Course title/body、字幕、source material 和 AI Tutor knowledge 不放在 UI message 文件中；它们按 Course/Section/Lesson、locale 和版本保存。

## 语言规则

页面只显示一种语言，就是地址栏里的语言（`/[locale]/...`）。

- 界面文案只放这里，`tests/unit/i18n-guard.test.ts` 检查两份语言包一致、中文里没有未翻译的英文词。
- 日期用 `Intl` 并传页面语言。
- 服务端不写给页面看的句子：接口返回错误码，页面用语言包翻译。要在站内稍后显示的通知，写入时存两种语言（`copies`），读取时按页面语言取。
- `user.locale` 是用户选的语言，只给页面之外的地方用（邮件、AI Tutor 的回答语言）。页头切换语言和设置页都会更新它。
- 课程标题和正文是数据，目前只有一种语言（见上）。

浏览器里的整页检查是 `tests/e2e/locale-purity.ts`，浏览器语言设成相反的语言，读渲染结果。


## 全量静态审计

在安装锁定依赖后运行 `npm run audit:i18n`。脚本发现仓库内所有匹配 EN/ZH 文件名的 JSON 词典，检查重复键、对象与数组形状、空值、缺项和插值参数。它同时用 TypeScript AST 扫生产源文件并输出分母。加上 `-- --json` 导出完整候选位置。

现有 Verify 的单元测试运行真实仓库审计。CI 对照合入或推送前的 Git SHA，新分支首次推送对照公司 dev。新增的 JSX 文案（含可解析的拼接或模板）、可访问性属性硬编码、直接显示的原始错误及依赖浏览器默认语言的格式化会使检查失败。历史候选仍由全量扫描列出，脚本按 Git 基线比较发现的实例，代码库无需维护历史豁免表。动态 API 文案、状态值、CMS 内容及缓存需要成对运行测试确认。课程、人名等内容使用业务数据本身的语言属性。

公开规范见 [W3C HTML 语言声明](https://www.w3.org/International/questions/qa-html-language-declarations)、[Next.js 国际化](https://nextjs.org/docs/app/guides/internationalization) 和 [TypeScript AST 遍历](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API#traversing-the-ast-with-a-little-linter)。
