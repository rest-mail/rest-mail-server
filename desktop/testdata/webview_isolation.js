const readStorage = storage => JSON.stringify(Object.entries(storage));
if (typeof controlToken !== 'undefined') {
  const name = 'desk09-test-control';
  sessionStorage.setItem(name, controlToken);
  try {
    return { sessionStorage: readStorage(sessionStorage) };
  } finally {
    sessionStorage.removeItem(name);
  }
}

const find = id => document.querySelector(`[data-testid="${id}"]`);
async function waitFor(findValue, description) {
  for (let i = 0; i < 100; i++) {
    const value = findValue();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function readResponse(response) {
  return {
    status: response.status, url: response.url,
    headers: [...response.headers], body: await response.text(),
  };
}

// Read strings and property names on window and in app-owned data objects.
// Skip host objects and accessors to avoid invoking unrelated browser APIs.
function readGlobals() {
  const values = [];
  const seen = new WeakSet();
  function collect(object) {
    if (seen.has(object)) return;
    seen.add(object);
    for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(object))) {
      values.push(name);
      const value = descriptor.value;
      if (typeof value === 'string') values.push(value);
      if (!value || typeof value !== 'object') continue;
      const prototype = Object.getPrototypeOf(value);
      if (prototype === Object.prototype || prototype === null || Array.isArray(value)) collect(value);
    }
  }
  collect(window);
  return JSON.stringify(values);
}

await waitFor(() => find('signin-submit'), 'the real sign-in form');
const fetchResponses = [];
const bindings = [];
const sessionEvents = [];
const bridge = {};
const nativeFetch = window.fetch;
const dispatchEvent = window._wails.dispatchWailsEvent;
window._wails.dispatchWailsEvent = function (event) {
  if (event.name === 'session:changed') sessionEvents.push(event.data);
  return dispatchEvent.call(this, event);
};
window.fetch = async function (url, options) {
  const response = await nativeFetch.call(this, url, options);
  if (new URL(url, location.href).pathname === '/wails/runtime' && typeof options?.body === 'string') {
    const { args } = JSON.parse(options.body);
    const method = args?.methodName;
    if (method === 'main.Session.SignIn' || method === 'main.Session.Status') {
      bindings.push({ method, ...await readResponse(response.clone()) });
    }
    if (args?.name === 'mcp:ui:response' && args.data?.id?.startsWith('desk09-')) {
      bridge[args.data.id] = args.data;
    }
  }
  return response;
};

try {
  for (const [field, value] of Object.entries({ server, email: 'desk09@example.test', password: 'fixture-password' })) {
    const input = find(`signin-${field}`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  find('signin-submit').click();

  const status = await waitFor(() => bindings.find(value =>
    value.method === 'main.Session.Status' && value.status === 200 && JSON.parse(value.body).SignedIn
  ), 'a signed-in Wails Session.Status response');
  await waitFor(() => sessionEvents.some(event => event.SignedIn && event.Email === 'desk09@example.test'),
    'the signed-in Wails session event');
  const signIn = bindings.find(value => value.method === 'main.Session.SignIn');
  if (signIn?.status !== 200 || JSON.parse(signIn.body).NeedsTOTP !== false ||
      JSON.parse(status.body).Email !== 'desk09@example.test') {
    throw new Error('The native sign-in binding did not return the fixture session');
  }

  for (const [path, marker] of [
    ['/api/v1/desk09/probe', 'desk09 fixture'],
    ['/restmail/desk09/download', 'desk09 download'],
  ]) {
    const response = await readResponse(await fetch(path));
    if (response.status !== 200 || !response.body.includes(marker)) {
      throw new Error(`The proxy did not return the upstream fixture for ${path}`);
    }
    fetchResponses.push(response);
  }

  // Dispatch into the actual listener installed by registerUIBridge and
  // capture its response in the browser, before the native MCP redactor.
  for (const action of ['snapshot', 'tabs', 'themeGet', 'themeList']) {
    const id = `desk09-${action}`;
    window._wails.dispatchWailsEvent({
      name: 'mcp:ui:request', data: { id, action, window: 'main' },
    });
    const reply = await waitFor(() => bridge[id], `the ${action} bridge reply`);
    if (!reply.ok || !Object.hasOwn(reply, 'result')) {
      throw new Error(`The UI bridge did not return a result for ${action}`);
    }
  }
} finally {
  window.fetch = nativeFetch;
  window._wails.dispatchWailsEvent = dispatchEvent;
}

return {
  'fetch responses': JSON.stringify(fetchResponses),
  'document.cookie': document.cookie,
  localStorage: readStorage(localStorage),
  sessionStorage: readStorage(sessionStorage),
  'window globals': readGlobals(),
  'session bindings': JSON.stringify({ bindings, sessionEvents }),
  'UI bridge': JSON.stringify(bridge),
};
