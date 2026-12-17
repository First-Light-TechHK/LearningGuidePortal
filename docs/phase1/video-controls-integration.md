# dev 视频控件整合

## 2026-12-14 画面可见性回归

- 普通课和 Demo 都使用整幅画面的透明按钮。进入画面时可以显示控制条，按钮本身在悬停、按下、键盘聚焦和禁用时都必须透明。图标、焦点框和缓冲反馈各自绘制。
- 抽出播放器样式后，课程页的通用按钮悬停背景优先级高于透明按钮。通用规则用 `:where(:not(.la-video-surface))` 明确排除视频点击层，保留编辑器按钮的反馈。Demo 显式导入共享样式。
- `npm run lint` 检查全局样式中的通用按钮交互和直接给画面按钮加背景的规则。它只检查已知选择器结构。浏览器回归须加载课程及播放器样式，使用有纹理的视频，在指针移入、移向控制条、再次进入画面等过程中检查合成画面。只有时间推进、控制条出现或生成截图都不能证明画面可见。
- 人工复测时让视频持续播放，在画面外、画面中间和底部控制条间往返，无需点击。检查画面及片内字幕持续可见，键盘和点击均可操作。切换课程和语言，普通刷新后重复。

### 首次播放

浏览器可能在 React 接管页面前就已加载媒体信息。普通播放器和 Demo 的播放控件在可响应前应禁用。接管时读取当前视频已有的时长和位置，媒体尚未就绪时继续响应后续事件。播放按钮可用后，第一次点击应开始播放，请勿把时长已知作为能否播放的前提。

复测时分别让媒体先到和脚本先到。在前一种情况下，脚本到达前按钮不可用，接管后无需再次加载视频即可显示正确时长。在后一种情况下，点击后媒体到达即可播放。两种路径均应核对用户看到的进度、播放状态和画面。

## 首次整合记录

日期：2026-10-30。本次在 dev 的合并提交 a48525c 上按用户追加要求手工整合，保留 5533b8c 的音量控制和课程位置恢复；没有用功能分支整文件替换 dev 播放器。

## 改动及边界

- `ControlledVideo.tsx` 保留音量 0–100、外部 muted/volume 同步、纵向弹层、键盘/指针捕获和关闭逻辑；补入拖动预览/松手单次 seek、取消拖动、精确提示与 RAF 同步。
- `la-video-seek` 继续是播放进度 input 的身份，外部包装为 `la-video-seek-container`。CSS 轨道/滑块只作用于该 input，不再用通用 input[type=range] 规则处理播放进度，避免覆盖纵向音量样式。
- 播放进度移除普通表单的 padding/border，显示已播放颜色。指针精度 0.01 秒；键盘 Home/End 到端点，左右步进 min(5秒,时长/10)。非指针程序/键盘输入继续即时 seek。
- 透明原生 surface button 覆盖视频及黑边，控制条和展示浮窗在独立层级。画面点击成功切换状态后显示对应半透明图标，700ms 内轻微放大/淡出；减少动态效果时只淡出。播放被拒绝或被预览策略立即暂停时不显示成功播放图标；更换来源、emptied、卸载清理反馈和待完成动作。
- 视频封面的初始播放图形保持视觉样式，改为 aria-hidden 装饰，实际交互统一走双语可访问 surface button（已有 videoSurfacePlay/videoSurfacePause 文案），支持 Enter/Space。
- `LessonContentPlayer.tsx` 只改封面图形这一处 JSX，保留 dev 的 videoSeekTarget、reportProgress(followTimeline) 参数、onVideoProgress 三参数调用、预览门槛与 onSeeked/结束逻辑。RAF 仅更新控件，不调用业务回调、不新增 Study 写入。
- 控制条按钮 hover 为 10% 白色、按下 16%；surface button 本身始终透明。
- 没有新增第三方播放器依赖、业务接口、数据库迁移、价格或 Entitlement 规则。

## 验证

- 生产 `npm run build` 通过，TypeScript 及修改组件/新增测试的 ESLint 无错误。LessonContentPlayer 原有头像 img 性能提示保留，没有加 lint 屏蔽。
- 新增 `video-progress-real-page.test.ts` 从之前功能分支测试恢复并针对 dev 音量控件调整：两种语言、鼠标/390px 触摸、真实 flowers.webm Range 响应，验证 0/25/50/75/100% 定位、取消拖动、RAF、源切换、播放/暂停反馈消失、键盘、reduced-motion、全屏和同一播放器的纵向音量/静音调节。
- 进度实际定位误差 <0.06 秒；控件/媒体时间差 <0.04 秒，屏蔽 timeupdate 后 RAF 误差 <0.1 秒。样式验证采用真实 input 方向/尺寸与截图，未依赖 Chrome 无法可靠读取的原生 track 伪元素 computed style。
- 保留的 dev 音量用例继续覆盖鼠标/触摸/键盘、静音联动、面板溢出和外部关闭。新增 surface 后，旧测试的画面点击/悬停改为操作该语义化按钮；失败 play 仍不显示错误的成功反馈。
- course-mode-position 页面用例的原有即时 scrollTop 断言存在异步滚动竞态；等待真实滚动 >0 后保留原断言，未更改恢复策略或减弱条件。
- 13 项相关页面/视频回归全部通过：video-progress-real-page、video-seek-page、video-controls、video-volume-control、video-chapter-seek-page、video-exhibit-page、exhibit-dialog-page、course-mode-position-page、overview-mode-sync-page、video-lesson-completion-page、video-lesson-completion。
- 16 项服务/规则/API 回归通过：course-mode-position、course-learning-mode、course-learning-mode-api、video-lesson-point、knowledge-progress。
- 截图位于本地忽略目录 test-results/video-progress、video-volume、course-mode-position、exhibit-dialog。

## 发布检查

本次尚未提交或部署。目标环境需按 release-runbook 检查私有媒体 Range、预览截止、前后跳转、不同模式最后访问点恢复、知识点跟随、展示浮窗/全屏、完成课程及过期访问。Safari/iOS/Firefox 真机和 Figma 节点验收尚未完成；Chrome 本地通过不能替代这些验收。
