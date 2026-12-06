# Phase 07 隔离工作区凭据路径恢复

日期为2026年12月6日，时区为 Asia/Shanghai。

## 根因与现有凭据验证

`Settings` 默认从相对当前目录的 `.env` 读取设置。隔离创作工作区已有有效的 Fernet 主密钥，其 `.env` 内的主密钥可成功解密该工作区数据库内全部1条已保存 Provider 凭据。仓库根目录 `.env` 缺少该主密钥，`apps/api/.env` 不存在，进程、用户及系统环境均未设置主密钥。由仓库目录直接启动的续接命令因而可能报告 `MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED`。

标准 `start-tidal-echo-workspace.ps1` 已将 API 的 WorkingDirectory 设为隔离工作区，能正确读取工作区 `.env`。遗漏发生在从仓库目录使用普通 `get_settings()` 的独立续接入口，即使其已经设置 `TIDAL_ECHO_WORKSPACE_ROOT`。

本轮通过内存中的解密布尔值验证现有凭据可用性。终端只输出路径、凭据数量、成功与否等元数据。凭据值和密文均未序列化。实际数据库使用 `mode=ro` 和 `PRAGMA query_only=ON` 访问，文件 SHA-256 前后相同。

## 最小修复

`apps/api/app/settings.py` 现在在使用默认相对 `.env` 配置时，依据既有 `TIDAL_ECHO_WORKSPACE_ROOT` 读取明确指定工作区的绝对 `.env` 路径。

- 空字符串或纯空白的工作区设置返回 `TIDAL_ECHO_WORKSPACE_ROOT_INVALID`。
- 工作区或其主密钥缺失时，设置保持缺少主密钥的状态，凭据校验继续阻断。
- 显式配置的 dotenv 路径和 `env_file=None` 保持优先级。
- 未设置工作区变量时，原有当前目录行为保持兼容。
- 进程环境主密钥保持原有优先级。

标准隔离服务启动入口仍为以下命令。

```powershell
$workspace = Join-Path $env:LOCALAPPDATA "AI Narrative World Engine\phase07-runs\tidal-echo"
.\scripts\start-tidal-echo-workspace.ps1 -Workspace $workspace
```

从仓库目录运行独立 Python 续接命令时，应在导入数据库服务前明确绑定工作区和数据库。以下片段只加载设置。

```python
import os
from pathlib import Path

workspace = Path(os.environ["LOCALAPPDATA"]) / "AI Narrative World Engine" / "phase07-runs" / "tidal-echo"
os.environ["TIDAL_ECHO_WORKSPACE_ROOT"] = str(workspace)
os.environ["DATABASE_URL"] = "sqlite:///" + (workspace / "tidal-echo.sqlite").as_posix()

from app.settings import get_settings

get_settings.cache_clear()
settings = get_settings()
```

## 回归与当前边界

新增 `apps/api/tests/test_settings_workspace.py` 的10项合成回归覆盖不同 cwd 下的正常 `get_settings()` 入口与 `CredentialVault` 解密、无工作区时的兼容行为、缺失目录或文件、缺失主密钥、空白路径、显式 dotenv 禁用、专用路径以及进程环境优先级。

修复前记录为6 failed、4 passed。修复后与 memory embeddings、model gateway、Tidal Echo connection 测试共同运行，结果为 **86 passed**，15条既有弃用警告。Provider 和 embedding provider 均 disabled，测试数据库为内存 SQLite，pytest 启动前默认 dotenv 读取已关闭。新增用例仅在临时目录创建合成 `.env`，退出时清理 settings 缓存。

证据保存在 `logs/test-runs/phase07-workspace-vault-settings-red-2026-12-06.log` 和 `logs/test-runs/phase07-workspace-vault-settings-green-2026-12-06.log`。红测记录中的随机合成主密钥已脱敏。

修复后另从仓库 cwd 经正常 `get_settings()` 和 `CredentialVault` 再次确认现有隔离凭据可解密，数据库哈希未变化，真实 Provider 调用数为0。该结果建立了本机解密路径恢复证据。供应商认证、第8章恢复及正式质量审核仍待真实调用验证，现有费用闸门保持原值。

本次未涉及 Web 页面或接口，验证范围集中于设置加载、凭据库和连接入口。

## 后续全量回归与独立复核

修复后另执行 Provider-disabled API 全量回归，结果为 **1,723 passed、41 skipped、4,884 warnings**，用时 **596.74秒**，退出码0。此前86项定向回归作为独立历史记录保留。

全量启动器在导入 pytest 前逐项确认 `DATABASE_URL=sqlite://`、Provider 和 embedding provider 均 disabled、API key 与 master key 为空，并清除 `TIDAL_ECHO_WORKSPACE_ROOT` 和 `LITERARY_EXPERIMENT_ROOT`。`Settings.model_config["env_file"]` 设为 `None`。测试使用内存或临时合成数据库，实际作者库与隔离创作库均未参与测试。

全量日志为 `logs/test-runs/phase07-full-provider-disabled-api-regression-workspace-settings-2026-12-06.log`。日志安全扫描的 API key 形态、Bearer 鉴权头、Fernet 主密钥形态和 private-key header 匹配数均为0，失败摘要匹配数为0。

独立审查使用合成内存数据库，经 `ModelRouter` 的 WRITER 路由和 `ProviderCredentialResolver` 完成凭据解析验证。删除合成工作区 `.env` 并清理设置缓存后，探针返回 `MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED`，`accounted_calls` 为0。该独立探针仅访问合成凭据。前述真实隔离库只读解密由本轮凭据路径审计单独完成。

上述证据覆盖本机设置和解密路径，真正供应商认证仍待费用闸门允许后的真实请求验证。
