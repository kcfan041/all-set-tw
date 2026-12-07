// 產生 onprem/docker/seccomp-chromium.json。
//
// Chromium 的 sandbox 需要建立 user namespace，Docker 預設的 seccomp 設定在容器沒有
// CAP_SYS_ADMIN 時會擋下這些系統呼叫。這個腳本以 Docker 官方的預設設定為基礎，只額外
// 放行 sandbox 需要的幾個系統呼叫，其餘限制維持不變。這樣容器可以：
//   - 維持非 root、cap_drop: ALL、no-new-privileges
//   - 同時保留 Chromium 自己的 sandbox（不需要 --no-sandbox）
//
// 來源：moby/moby 的 vendor/github.com/moby/profiles/seccomp/default.json（Apache-2.0）。
// 更新方式：調整 MOBY_REF 後執行
//   node onprem/docker/build-seccomp.mjs && npx prettier --write onprem/docker/seccomp-chromium.json
// 並檢視 diff。
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MOBY_REF = "docker-v29.8.0";
const SOURCE = `https://raw.githubusercontent.com/moby/moby/${MOBY_REF}/vendor/github.com/moby/profiles/seccomp/default.json`;

// clone／unshare／setns：建立與進入 user、pid、network namespace。
//   clone3 維持預設設定的 ENOSYS（glibc 會自動退回 clone），避免與既有規則衝突。
// chroot：sandbox 在新的 user namespace 內把檔案系統根目錄換成空目錄。
//   預設設定只在容器擁有 CAP_SYS_CHROOT 時放行；我們 drop 了所有 capability，
//   所以在這裡放行系統呼叫本身——核心仍然要求呼叫者在自己的 user namespace 內
//   擁有 CAP_SYS_CHROOT，容器內的一般程序無法使用。
const SANDBOX_SYSCALLS = ["chroot", "clone", "setns", "unshare"];

const response = await fetch(SOURCE);
if (!response.ok)
  throw new Error(`Unable to download ${SOURCE}: HTTP ${response.status}`);
const profile = await response.json();
if (
  profile.defaultAction !== "SCMP_ACT_ERRNO" ||
  !Array.isArray(profile.syscalls)
)
  throw new Error("Unexpected seccomp profile format.");

profile.syscalls.push({
  names: SANDBOX_SYSCALLS,
  action: "SCMP_ACT_ALLOW",
  comment: `ALL SET: allow the Chromium sandbox to create user namespaces (base profile: moby ${MOBY_REF})`,
});

const target = fileURLToPath(
  new URL("./seccomp-chromium.json", import.meta.url),
);
writeFileSync(target, `${JSON.stringify(profile, null, 2)}\n`);
console.log(`Wrote ${target} from ${MOBY_REF}`);
