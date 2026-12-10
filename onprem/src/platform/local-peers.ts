// 「本機連線」在容器裡長什麼樣子。
//
// 以 compose 預設的 127.0.0.1:8787 發佈 port 時，從主機連進來的連線在容器內看到的來源位址
// 是容器的預設閘道（bridge 的 gateway），不是 loopback。遠端 MCP 關閉時，主機層用這個位址
// 判斷連線是否來自本機。只有在容器內才採用：直接跑在主機上時，預設閘道是路由器，不能信任。
import { existsSync, readFileSync } from "node:fs";

export function isContainer() {
  return existsSync("/.dockerenv") || existsSync("/run/.containerenv");
}

/** 解析 /proc/net/route 的預設路由（IPv4）。 */
export function parseDefaultGateway(routeTable: string): string | undefined {
  for (const line of routeTable.split("\n").slice(1)) {
    const [, destination, gateway, flags] = line.trim().split(/\s+/);
    if (destination !== "00000000" || !gateway || gateway.length !== 8)
      continue;
    // RTF_GATEWAY
    if ((Number.parseInt(flags ?? "0", 16) & 0x2) === 0) continue;
    const octets = gateway
      .match(/../g)!
      .map((byte) => Number.parseInt(byte, 16));
    if (octets.some((octet) => Number.isNaN(octet))) continue;
    // 以主機位元組順序（little-endian）儲存。
    return octets.reverse().join(".");
  }
  return undefined;
}

export function detectLocalPeers(extra: readonly string[] = []): Set<string> {
  const peers = new Set(extra.map((peer) => peer.trim().toLowerCase()));
  peers.delete("");
  if (isContainer()) {
    try {
      const gateway = parseDefaultGateway(
        readFileSync("/proc/net/route", "utf8"),
      );
      if (gateway) peers.add(gateway);
    } catch {
      // 讀不到就只接受 loopback。
    }
  }
  return peers;
}
