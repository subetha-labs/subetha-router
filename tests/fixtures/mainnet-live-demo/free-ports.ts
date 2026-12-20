/**
 * 試験用: 空いている loopback の port を、まとめて選ぶ。
 *
 * 全ての socket を**同時に**開いたまま番号を読み、その後でまとめて閉じる。1 つずつ開いて閉じると、OS が同じ番号をもう 1 度渡すことがあり、
 * 同じ port を 2 つの役に配ってしまう。閉じた後に、ほかの process がその番号を取ることは、防げない（その時は、起動が `EADDRINUSE` で
 * 失敗する: 購入を始める前）。
 */
import { createServer, type Server } from "node:net";

export async function freePorts(count: number): Promise<number[]> {
  const servers: Server[] = [];
  try {
    for (let index = 0; index < count; index += 1) {
      const server = createServer();
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
    }
    return servers.map((server) => (server.address() as { port: number }).port);
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  }
}
