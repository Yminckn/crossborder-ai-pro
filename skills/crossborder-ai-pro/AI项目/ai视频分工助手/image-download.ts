// 将生图服务提供的临时地址保存为本地图片，供稍后排期使用。
import dns from 'node:dns/promises';
import https from 'node:https';
import { BlockList } from 'node:net';
import type { IncomingMessage } from 'node:http';

const excluded = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3]
] as const) excluded.addSubnet(address, prefix);

export async function downloadGeneratedImage(source: string) {
  let url = new URL(source);
  const signal = AbortSignal.timeout(20000);
  const limit = 32 * 1024 * 1024;
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (url.protocol !== 'https:' || url.username || url.password || url.port)
      throw new Error('图片地址无效');
    const { address } = await dns.lookup(url.hostname, { family: 4 });
    if (excluded.check(address)) throw new Error('图片需要使用公网地址');
    // 连接刚核实的 IP，Host 与 TLS 证书均使用服务返回的域名。每次重定向重新核对。
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = https.get({ hostname: address, servername: url.hostname, path: url.pathname + url.search,
        headers: { Host: url.hostname, Accept: 'image/*' }, agent: false, signal }, resolve);
      request.once('error', reject);
    });
    if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.destroy();
      url = new URL(res.headers.location, url);
      continue;
    }
    if (res.statusCode !== 200 || Number(res.headers['content-length']) > limit) {
      res.destroy();
      throw new Error('图片下载失败');
    }
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of res) {
      length += chunk.length;
      if (length > limit) throw new Error('图片过大');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return { bytes, extension: 'png' };
    if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { bytes, extension: 'jpg' };
    if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return { bytes, extension: 'webp' };
    throw new Error('未知图片格式');
  }
  throw new Error('图片重定向过多');
}
