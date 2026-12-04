# OpenAI 账号授权工作台

独立的 Vue 3 + Fastify 管理工作台。凭据加密保存在 SQLite 中，通过 Sub2API 管理员密钥完成 OAuth 导入、刷新、健康检测和失效后的托管重授权。

## 功能

- 批量导入 `邮箱--密码--2FA密钥`，两个分隔符均接受独立的连续 2 个及以上半角 `-`。
- 账号列表、搜索、删除、弹窗查看已保存的邮箱/密码/2FA、自动更换 2FA 并导入 Sub2API、点击自动授权、手动刷新与健康检测；列表自动刷新任务、授权、健康和同步状态。
- 点击账号的钥匙图标后，后台先登录账号、更换并确认新 2FA、保存新密钥，再检查登录设备。仅有一个设备时视为当前登录设备，跳过退出所有设备和重新登录，直接授权并导入 Sub2API；存在多个设备或无法确认设备数量时，仍先退出所有设备、使用新密钥重新登录，再授权导入。新密钥保存后，退出请求或重新登录失败时停止后续导入，保留新密钥；重试会重新检查设备数量，不会再次更换密钥。如远端已停用旧 2FA 而未完成新验证器激活，应立即重试该操作。OpenAI 提示退出所有设备可能最多需要 30 分钟生效；需要退出时，工作台在退出请求成功返回后重新登录并继续导入。
- 点击“更换 2FA”会先打开与“自动授权”相同的配置弹窗，可修改 Sub2API 账号名称、导入模板、模型白名单、模型映射、分组和代理，或选择使用全局配置；确认后保存配置并启动更换流程，完成后自动按此配置授权并导入 Sub2API。“自动授权”也可以单独使用当前已保存的 2FA 密钥。2FA 更换结果与后续授权结果分别显示，导入失败可重试授权。
- 账号列表显示六个操作步骤及当前进度，执行中和失败时自动展开；失败步骤保留原因，完成后可展开查看。步骤记录保存在任务中，刷新页面后仍可查看；旧任务保留原有结果显示。
- 已导入 Sub2API 的账号可单独暂停或恢复调度，手动暂停状态会在重授权后保留；“预计剩余可用时间”排除工作台或 Sub2API 中已暂停调度的账号，恢复后自动重新纳入计算。
- 全局配置模型白名单、模型映射、并发数量、优先级、分组、负载系数与过期自动暂停。
- 自动授权默认使用账号专属配置，首次配置时与模型白名单一样带入全局模型映射；旧版本保存的空映射也会在打开授权弹窗时带入全局默认值。映射可单独修改并保存到账号，后续自动重授权复用该配置；保存后主动清空的映射不会再次自动填入。仍可手动选择使用全局配置。
- 自动从 Sub2API 选择账号数最少、延迟最低的可用代理；没有可用代理时不传 `proxy_id`。
- 管理员会话、CSRF 校验、登录限速、AES-256-GCM 凭据加密和审计记录。

验证码、安全检查、邮箱验证和设备验证不会被绕过，检测到后账号会进入“需人工处理”状态。

## Docker Compose 部署

服务器需安装 Docker Engine 和 Docker Compose 插件（`docker compose`）。Compose 使用已发布的 `1.0.0` 镜像，镜像地址在 `compose.yaml` 的 `services.workbench.image` 中指定。

所有运行配置和密钥均保存在项目根目录的 `config.yaml`。首次部署复制模板并填写配置：

```bash
cp config.example.yaml config.yaml
```

填写 `auth.password`、`security.master_key`、`security.session_secret` 和 `sub2api.admin_key`。主密钥与会话密钥分别可通过 `openssl rand -base64 32` 和 `openssl rand -base64 48` 生成。容器连接宿主机 Sub2API 时，将 `sub2api.base_url` 改为 `http://host.docker.internal:8080/api/v1`。

`auth.username` 默认为 `admin`，长度为 3–64 位，只允许英文字母、数字、`.`、`_`、`-`，不能包含中文、空格或 `@`。用户名不符合要求时，服务会校验失败并反复重启，处理方法见 [部署文档的用户名排错说明](./DEPLOYMENT.md#管理员用户名校验失败反复重启)。

在项目目录拉取镜像并启动：

```bash
cd /opt/openai-auth-workbench
mkdir -p data
sudo chown -R 1000:1000 data config.yaml
sudo chmod 700 data
sudo chmod 400 config.yaml
docker login crpi-no16jw5ywcx0jgxw.cn-beijing.personal.cr.aliyuncs.com
docker compose pull workbench
docker compose up -d --no-build --wait
docker compose ps
docker compose logs --tail=100 workbench
```

浏览器访问 `http://服务器IP:1000`，默认用户名为 `admin`，密码为 `auth.password` 的值。Compose 自动配置端口、健康检查和宿主机地址映射，SQLite 数据保存在宿主机 `data` 目录。

在项目目录同步最新 Compose 配置、拉取镜像并更新容器：

```bash
git pull --ff-only
docker compose pull workbench
docker compose up -d --no-build --wait
```

Compose 会使用新镜像替换有变更的容器。切换版本时修改 `compose.yaml` 中的镜像标签；同一标签重新发布时也需要先执行 `pull`。更新时保留原 `config.yaml` 和 `data`；包含停机备份的完整更新流程见部署文档。修改 `config.yaml` 后，执行 `docker compose up -d --no-build --force-recreate --wait workbench` 重新挂载并加载配置。

管理员会话默认不设置空闲和绝对过期时间。每次有效 API 请求都会续写持久化 Cookie；同一账号可在多台设备同时保持登录。浏览器仍可能清理 Cookie，主动退出登录、修改会话密钥或提升会话版本会使已有会话失效。刷新时遇到网络或服务器错误会重试恢复会话。

首次部署、已有配置迁移、更新和故障排查参见 [完整启动与部署文档](./DEPLOYMENT.md)。

## 配置说明

`config.example.yaml` 是唯一配置模板；`config.yaml` 保存实际配置，已被 Git 和 Docker 构建上下文排除，镜像内只包含空密钥模板。

| 字段 | 用途 |
| --- | --- |
| `auth.username` | 管理员用户名，默认 `admin`；3–64 位英文字母、数字、`.`、`_`、`-` |
| `auth.password` | 工作台登录密码 |
| `auth.password_hash` | 可选的 Argon2 密码哈希，通过 `pnpm hash-password` 生成；与 `auth.password` 二选一 |
| `security.master_key` | 32 字节加密主密钥，支持 Base64 或 64 位十六进制编码 |
| `security.session_secret` | 管理员会话签名密钥 |
| `sub2api.admin_key` | Sub2API 管理员密钥 |
| `sub2api.base_url` | Sub2API 接口地址，修改后重启服务 |

扫描周期和导入模板也可在“设置”页面修改，页面保存值写入 SQLite 并优先于 YAML 默认值。

- `check_interval_minutes`：主动检测间隔，默认 5 分钟。每个周期同步 Sub2API 状态、检查令牌并测试账号；确认授权失效后自动创建重新授权任务。
- `proxy_policy`：`auto` 自动选择、`direct` 不使用代理、`fixed` 固定代理。

通过 HTTPS 反向代理访问时，将 `server.trust_proxy` 和 `server.cookie_secure` 都改为 `true`。

## 本地开发

复制 `config.example.yaml` 为 `config.yaml`，填写四项凭据，并将 `sub2api.base_url` 设置为本机可访问的地址。Windows PowerShell 也可运行初始化脚本：

```powershell
./scripts/init-config.ps1 -AdminPassword '你的登录密码' -Sub2APIAdminKey '你的管理员密钥' -Sub2APIBaseUrl 'http://127.0.0.1:8080/api/v1'
```

脚本生成随机主密钥和会话密钥，直接写入 `config.yaml`；已有配置时拒绝覆盖。

```powershell
pnpm install
pnpm test
pnpm typecheck
pnpm dev
```

前端为 `http://localhost:5173`，后端为 `http://localhost:1000`。生产构建使用 `pnpm build`，再通过 `pnpm start` 启动。

## 备份

停止服务后备份整个 `data` 目录和 `config.yaml`。已有数据库必须配套保留原来的 `security.master_key`，否则无法解密账号密码和 2FA 密钥；保留 `security.session_secret` 可维持已有登录会话。
