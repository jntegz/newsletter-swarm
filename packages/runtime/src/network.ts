/**
 * The network an address stands for in a rate limit: an IPv4 address itself, or the /64 an IPv6
 * address is in. One connection is given a whole /64, so counting single IPv6 addresses would let
 * one caller have as many limits as they like. An IPv4 address written as IPv6
 * (::ffff:192.0.2.1, or ::ffff:c000:201) is that IPv4 address; anything unreadable is its own key.
 */
export function callerNetwork(ip: string): string {
  if (!ip.includes(':')) return ip;
  // The dotted end of a mapped address, as the two groups it stands for.
  const address = ip
    .toLowerCase()
    .replace(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/, (_, ...bytes: string[]) => {
      const [a = 0, b = 0, c = 0, d = 0] = bytes.map(Number);
      return `${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
    });
  const [head = '', tail] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (groups.length !== 8 || !groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return ip;
  const parts = groups.map((group) => Number.parseInt(group, 16));
  const [, , , , , marker = 0, high = 0, low = 0] = parts;
  if (marker === 0xffff && parts.slice(0, 5).every((part) => part === 0)) {
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  }
  return `${parts
    .slice(0, 4)
    .map((part) => part.toString(16))
    .join(':')}::/64`;
}
