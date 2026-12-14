/**
 * The hostname table the server and the clip page test their shared rule with
 * (`website/__tests__/clip-hostname.test.mjs` in the server repo): the app's Share Link gate
 * and Lightning address check must decide every row the same way.
 */
export const SHARED_PUBLIC_HOST_CASES: readonly (readonly [host: string, isPublic: boolean])[] = [
  ['example.com', true],
  ['FEEDS.Example.CO.UK', true],
  ['example.xn--p1ai', true],
  ['xn--e1afmkfd.xn--p1ai', true],
  ['podcast.xn--80asehdb', true],
  ['localhost', false],
  ['app.localhost', false],
  ['router.home.arpa', false],
  ['home.arpa', false],
  ['printer.local', false],
  ['printer.local.', false],
  ['svc.internal', false],
  ['127.0.0.1', false],
  ['[::1]', false],
  ['example.com.', false],
  ['my_host.example.com', false],
  ['-bad.example.com', false],
  ['example.c', false],
  ['example.123', false],
  ['example.xn--', false],
  ['', false],
];
