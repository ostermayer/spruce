/**
 * Just enough DOM for react-dom/client to mount the app's components in Node, with effects and
 * re-renders. React Native's primitives become elements that keep the props a test reads.
 */
type ReactLike = {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
  act: (work: () => void | Promise<void>) => Promise<void>;
};

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

export class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  attributes = new Map<string, string>();
  style: Record<string, unknown> = {};
  namespaceURI = HTML_NAMESPACE;
  textValue = '';

  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    readonly ownerDocument: FakeNode | null
  ) {}

  get tagName() { return this.nodeName; }
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): FakeNode | null { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get textContent(): string {
    return this.textValue + this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(value: string) {
    this.childNodes = [];
    this.textValue = value;
  }
  get nodeValue() { return this.textValue; }
  set nodeValue(value: string) { this.textValue = value; }

  addEventListener() {}
  removeEventListener() {}
  setAttribute(name: string, value: unknown) { this.attributes.set(name, String(value)); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  appendChild(child: FakeNode) { return this.insertBefore(child, null); }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    child.parentNode?.removeChild(child);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(at, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: FakeNode) {
    this.childNodes = this.childNodes.filter((node) => node !== child);
    child.parentNode = null;
    return child;
  }

  /** Every element below this one that `matches`, in document order. */
  findAll(matches: (node: FakeNode) => boolean): FakeNode[] {
    return this.childNodes.flatMap((node) => [...(matches(node) ? [node] : []), ...node.findAll(matches)]);
  }
}

function createFakeDocument(): FakeNode {
  const document = new FakeNode(9, '#document', null);
  const element = (name: string) => new FakeNode(1, name.toUpperCase(), document);
  return Object.assign(document, {
    createElement: element,
    createElementNS: (_namespace: string, name: string) => element(name),
    createTextNode: (value: string) => {
      const node = new FakeNode(3, '#text', document);
      node.textValue = value;
      return node;
    },
    documentElement: element('html'),
    activeElement: null,
  });
}

/** React Native as elements: `data-host`, `data-label`, `data-busy`, `data-name` and `data-size`. */
export function fakeReactNative(React: ReactLike, stub: () => unknown): Record<string, unknown> {
  const host = (name: string) =>
    function Host(props: Record<string, unknown>) {
      const state = props.accessibilityState as { busy?: boolean } | undefined;
      return React.createElement('div', {
        'data-host': name,
        'data-label': props.accessibilityLabel,
        'data-busy': state?.busy === undefined ? undefined : String(state.busy),
        'data-name': props.name,
        'data-size': props.size,
      }, props.children);
    };
  const known: Record<string, unknown> = {
    __esModule: true,
    ...Object.fromEntries(
      ['View', 'Text', 'TextInput', 'Image', 'TouchableOpacity', 'ActivityIndicator', 'Icon'].map((n) => [n, host(n)])
    ),
    Platform: { OS: 'ios', select: (options: Record<string, unknown>) => options.ios },
    StyleSheet: { create: (styles: unknown) => styles, flatten: (style: unknown) => style, hairlineWidth: 1 },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    useColorScheme: () => 'light',
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
  };
  return new Proxy(known, { get: (target, prop) => (prop in target ? target[prop as string] : stub()) });
}

/** Mounts one element. `done` unmounts it and puts the globals back. */
export async function mountForTest(
  React: ReactLike,
  loadClient: () => unknown,
  element: unknown
): Promise<{ root: FakeNode; done: () => Promise<void> }> {
  const document = createFakeDocument();
  const globals: Record<string, unknown> = {
    document,
    window: { document, addEventListener() {}, removeEventListener() {}, HTMLIFrameElement: class {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const target = globalThis as unknown as Record<string, unknown>;
  const before = Object.keys(globals).map((key) => [key, key in target, target[key]] as const);
  Object.assign(target, globals);
  const client = loadClient() as {
    createRoot: (node: FakeNode) => { render: (element: unknown) => void; unmount: () => void };
  };
  const container = new FakeNode(1, 'DIV', document);
  const reactRoot = client.createRoot(container);
  await React.act(() => reactRoot.render(element));
  return {
    root: container,
    done: async () => {
      await React.act(() => reactRoot.unmount());
      for (const [key, existed, value] of before) {
        if (existed) target[key] = value;
        else delete target[key];
      }
    },
  };
}
