# AGENTS.md

## 代码改动与合并前验证硬性要求

1. **禁止无验证合并代码改动**：本仓库尚未建立完备 CI；凡涉及 `server/`、`client/`、Dockerfile 或依赖锁文件的改动，合入前必须在隔离 worktree 中实际运行并记录验证结果：
   - 服务端：对改动及全部 `.js` 执行 `node --check`，并运行新增或既有测试（`npm --prefix server test`）及模块加载冒烟验证；
   - 前端：执行 `npm --prefix client run build` 确认生产构建通过（若 lockfile 仍指向 npmmirror，需注明所用 registry）。
2. **安全边界回归必检**：涉及文件上传、路径读写、备份导入导出或资源复制/删除接口的改动，必须同步验证路径边界限制（仅限 `uploads/` 内）、路由级与对象级权限校验，以及失败路径的临时文件清理。
3. **纯文档例外**：仅修改 `README.md` 等纯文档文件的 PR，可在逐行审查 diff 无误后直接合并。
