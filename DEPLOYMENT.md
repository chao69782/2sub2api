# Docker Compose 启动与部署

## 1. 准备源码

服务器安装 Docker Engine 和 Docker Compose 插件，并将项目放在 `/opt/openai-auth-workbench`。所有 Compose 命令均在项目根目录执行。生产环境拉取已发布镜像，当前版本为 `1.0.0`：

```text
crpi-no16jw5ywcx0jgxw.cn-beijing.personal.cr.aliyuncs.com/zhang1998/openai-auth-workbench:1.0.0
```

```bash
cd /opt/openai-auth-workbench
docker compose version
mkdir -p data
cp -n config.example.yaml config.yaml
```

## 2. 填写统一配置

编辑 `config.yaml`。全部密钥直接填写在 YAML 中，应用不再读取外部密钥文件。

```yaml
auth:
  username: "admin"
  password: "填写工作台登录密码"
  session_idle_minutes: 0
  session_absolute_hours: 0
  max_failed_attempts: 5
  lockout_minutes: 15

security:
  master_key: "填写32字节随机密钥的Base64编码"
  session_secret: "填写48字节随机值的Base64编码"

sub2api:
  base_url: "http://host.docker.internal:8080/api/v1"
  admin_key: "填写Sub2API后台取得的管理员密钥"
  request_timeout_seconds: 30
```

上面只展示需要关注的部分，其余字段保留模板默认值。字符串建议使用引号；单引号字符串中的单引号写成两个单引号。

`auth.username` 默认为 `admin`，必须为 3–64 位英文字母、数字、`.`、`_`、`-`，校验表达式为 `^[A-Za-z0-9._-]+$`。例如 `admin`、`admin_ops`、`ops-01` 均可使用；中文、空格、邮箱地址中的 `@` 或全角标点会导致启动失败。字符串加引号不会放宽用户名限制。

生成主密钥和会话密钥，分别将输出填入 `security.master_key` 和 `security.session_secret`：

```bash
openssl rand -base64 32
openssl rand -base64 48
```

`security.master_key` 也支持 64 位十六进制编码。已有账号数据时，必须保留原主密钥。`auth.password` 和 `auth.password_hash` 必须二选一；使用哈希时，运行 `pnpm hash-password` 后将输出写入 `auth.password_hash` 并删除 `auth.password`。

Windows 可使用以下脚本，直接生成完整配置：

```powershell
./scripts/init-config.ps1 -AdminPassword '你的登录密码' -Sub2APIAdminKey '你的管理员密钥'
```

脚本默认连接宿主机 Sub2API，支持 `-Sub2APIBaseUrl` 指定地址；已有 `config.yaml` 时拒绝覆盖。

### 旧部署迁移

升级前停止服务，将原有四个密钥文件的内容原样复制到以下字段：

| 原用途 | 新字段 |
| --- | --- |
| 工作台登录密码 | `auth.password` |
| 加密主密钥 | `security.master_key` |
| 会话签名密钥 | `security.session_secret` |
| Sub2API 管理员密钥 | `sub2api.admin_key` |

删除旧的 `password_file`、`master_key_file`、`session_secret_file` 和 `admin_key_file` 字段，以及启动参数或 Compose 中的旧密钥挂载。若原来使用 `auth.password_hash`，保留该字段即可。

确认新配置可启动后，删除原 `secrets` 目录。迁移应保留原密钥值，重新生成主密钥会导致现有账号凭据无法解密。会话密钥保持原值时，已有登录会话可继续使用。

### 地址与会话

Sub2API 在宿主机上时使用 `http://host.docker.internal:8080/api/v1`；同一 Docker 网络内可使用服务名，例如 `http://sub2api:8080/api/v1`。本地开发使用 `http://127.0.0.1:8080/api/v1`。

`auth.session_idle_minutes: 0` 和 `auth.session_absolute_hours: 0` 表示登录会话不自动过期。每次有效 API 请求续写持久化 Cookie，同一账号可在多台设备保持登录。浏览器仍可能清理 Cookie，丢失后需要重新登录。

使用 HTTPS 反向代理时，将 `server.trust_proxy` 与 `server.cookie_secure` 都改为 `true`。

## 3. 设置权限

容器使用 UID/GID `1000:1000` 运行：

```bash
sudo chown -R 1000:1000 data config.yaml
sudo chmod 700 data
sudo chmod 400 config.yaml
```

编辑配置时需要使用有权限的用户，例如 `sudoedit config.yaml`。`config.yaml` 已被 Git 和 Docker 构建上下文排除，真实密钥不会进入镜像。

## 4. 使用 Compose 拉取镜像并启动

先登录镜像仓库，再拉取镜像并启动服务：

```bash
docker compose config --quiet
docker login crpi-no16jw5ywcx0jgxw.cn-beijing.personal.cr.aliyuncs.com
docker compose pull workbench
docker compose up -d --no-build --wait
```

`compose.yaml` 指定发布镜像，并定义自动重启、`1000:1000` 端口映射、健康检查和宿主机地址映射。它只挂载项目目录中的 `config.yaml` 和 `data`，重建容器后继续使用原配置与数据库。`--no-build` 使用拉取的镜像启动，`--wait` 等待服务通过健康检查后返回。

### 从原有单容器部署切换

如果原来手动创建过名为 `openai-auth-workbench` 的容器，首次切换前停止并移除旧容器，避免容器名冲突：

```bash
docker stop openai-auth-workbench
docker rm openai-auth-workbench
docker compose pull workbench
docker compose up -d --no-build --wait
```

切换前确认原来的 `config.yaml` 与 `data` 位于当前项目目录。此步骤只需在首次迁移时执行，后续使用第 6 节的 Compose 更新流程。

## 5. 检查运行状态

```bash
docker compose ps
docker compose logs --tail=100 workbench
curl -f http://127.0.0.1:1000/health/ready
```

浏览器访问 `http://服务器IP:1000`，默认用户名为 `admin`，密码为 `auth.password` 的值。若配置了哈希，使用生成哈希时输入的原始密码。

## 6. 使用 Compose 更新版本

同步最新 Compose 配置并先拉取镜像。拉取成功后停止服务、备份数据库和密钥配置，再启动新版本：

```bash
cd /opt/openai-auth-workbench
git pull --ff-only
docker compose pull workbench
docker compose stop workbench
sudo tar -czf "/root/openai-auth-workbench-$(date +%Y%m%d-%H%M%S).tar.gz" data config.yaml
docker compose up -d --no-build --wait
docker compose ps
docker compose logs --tail=100 workbench
```

`git pull --ff-only` 适用于通过 Git 获取的项目；使用源码压缩包部署时，先更新 `compose.yaml`，再执行拉取和后续步骤。切换版本时修改 `services.workbench.image` 中的版本标签；同一标签重新发布时也需要先执行 `pull`。更新时保留原 `data` 和 `config.yaml`，包括其中的主密钥与会话密钥。

已完成备份时，也可在更新 Compose 配置后直接拉取镜像并更新容器：

```bash
docker compose pull workbench
docker compose up -d --no-build --wait
```

### 日常启停与配置修改

```bash
# 临时停止与恢复现有容器
docker compose stop workbench
docker compose start workbench

# 修改 config.yaml 后重新挂载并加载配置
docker compose up -d --no-build --force-recreate --wait workbench
```

`config.yaml` 以单文件绑定挂载到容器。部分编辑器和 `sed -i` 会通过替换文件保存修改，重新创建容器可确保挂载到最新文件。单纯执行 `restart` 不会重新创建挂载，修改配置后统一使用上述 `--force-recreate` 命令。此命令保留宿主机 `config.yaml` 和 `data`。

修改 `compose.yaml` 后运行 `docker compose up -d --no-build --wait` 应用变更；版本更新需要先拉取镜像，再运行 `up` 更新容器。

## 7. 常见问题

### 管理员用户名校验失败、反复重启

日志包含以下字段时，表示 `auth.username` 不符合格式要求：

```json
{
  "code": "invalid_format",
  "path": ["auth", "username"],
  "pattern": "/^[A-Za-z0-9._-]+$/"
}
```

Compose 配置了 `restart: unless-stopped`，因此校验失败后容器会反复重启、重复输出错误。这是应用启动时的用户名校验错误；`docker compose config --quiet` 只检查 Compose 配置，不能验证应用 YAML 中的用户名。

可以使用以下命令将用户名改为 `admin`，其余密码和密钥保持原值，再重新创建容器：

```bash
cd /opt/openai-auth-workbench
sudo sed -i -E 's/^([[:space:]]*)username:.*/\1username: "admin"/' config.yaml
docker compose up -d --no-build --force-recreate --wait workbench
docker compose ps
docker compose logs --since=1m --tail=50 workbench
```

启动成功后使用 `admin` 和原来的登录密码登录。`docker logs` 默认会包含当前容器的历史日志，排错时使用上面的 `--since=1m` 查看最近输出。

如果修改后仍提示同样错误，确认容器实际挂载的是当前项目的配置文件：

```bash
docker inspect openai-auth-workbench --format '{{range .Mounts}}{{println .Source " -> " .Destination}}{{end}}'
```

宿主机 `/opt/openai-auth-workbench/config.yaml` 应挂载到容器的 `/app/config/config.yaml`。排查时只需检查用户名和挂载路径，真实密钥保留在服务器配置中。

### 其他问题

- **配置不存在或校验失败**：确认宿主机 `config.yaml` 是文件、容器可读，四项凭据均已填写，主密钥解码后为 32 字节。只有模板而未填写密钥时，服务会拒绝启动。
- **无法访问 Sub2API**：检查 `sub2api.base_url` 与 `compose.yaml` 中的 `extra_hosts`，默认已配置 `host.docker.internal:host-gateway`。容器内的 `127.0.0.1` 指向容器自身。
- **端口被占用**：使用 `sudo ss -lntp` 检查；在 `compose.yaml` 中将 `ports` 改为 `"18000:1000"`，再执行 `docker compose up -d --no-build --wait`，容器内端口仍为 `1000`。
- **查看持续日志**：运行 `docker compose logs -f --tail=200 workbench`。
- **启动等待失败**：运行 `docker compose ps -a` 和 `docker compose logs --tail=200 workbench` 查看健康状态及错误，修正配置后重新执行启动命令。

## 8. 从源码构建与发布镜像

维护者在项目目录验证源码后，通过 Compose 构建并推送配置中的镜像标签。生产服务器使用前述拉取流程。

```bash
pnpm install
pnpm test
pnpm typecheck
pnpm build
docker compose build workbench
docker compose push workbench
```
