
interface TcpAddressInfo {
  address: string;
  family: string;
  port: number;
}

/** Publish a TCP listener address when the server binds a network socket.
 * Unix socket listeners have no host/port to publish and remain valid for
 * standalone services launched by kb-dev.
 */
export async function publishTcpListenAddress(
  address: TcpAddressInfo | string | null,
  host: string,
  publish: (bound: { host: string; port: number }) => Promise<void>,
  serviceName: string,
): Promise<void> {
  if (address === null) {
    throw new Error(`${serviceName} did not bind a listen address.`);
  }
  if (typeof address !== 'string') {
    await publish({ host, port: address.port });
  }
}
