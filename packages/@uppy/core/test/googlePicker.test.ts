import type { GooglePickerState } from '../lib/companion-client/googlePicker.js'
import type { AsyncStore } from '../lib/index.js'

import { h, render } from 'preact'
import { expect, it, onTestFinished, vi } from 'vitest'

import * as googlePicker from '../lib/companion-client/googlePicker.js'
import Core from '../lib/index.js'
import GooglePickerView from '../lib/provider-views/GooglePicker/GooglePickerView.js'

function setup(
  uppy: Core,
  getItem: AsyncStore['getItem'],
  pickerType: 'drive' | 'photos' = 'drive',
  picker = googlePicker,
  storageOverrides: Partial<Pick<AsyncStore, 'setItem' | 'removeItem'>> = {},
) {
  let state: GooglePickerState = { accessToken: undefined, loading: false }
  const setItem = storageOverrides.setItem ?? vi.fn(async () => {})
  const removeItem = storageOverrides.removeItem ?? vi.fn(async () => {})
  const controller = picker.createGooglePickerController({
    uppy,
    pickerType,
    clientId: 'client-id',
    apiKey: 'api-key',
    appId: 'app-id',
    requestClientId: 'GooglePicker',
    companionUrl: 'https://companion.example.com',
    store: picker.createGooglePickerStoreAdapter({
      uppy,
      getPluginState: () => state,
      setPluginState: (patch) => {
        state = { ...state, ...patch }
      },
    }),
    storage: { getItem, setItem, removeItem },
  })
  onTestFinished(() => controller.reset())
  return { controller, getState: () => state, setItem, removeItem }
}

it('shares an in-flight show() across overlapping calls and resets', async () => {
  using uppy = new Core()
  const firstRead = Promise.withResolvers<string | null>()
  const secondRead = Promise.withResolvers<string | null>()
  const thirdRead = Promise.withResolvers<string | null>()
  const reads = [firstRead.promise, secondRead.promise, thirdRead.promise]
  const { controller } = setup(uppy, () => reads.shift()!)

  const firstShow = controller.show()
  expect(controller.show()).toBe(firstShow)

  controller.reset()
  const secondShow = controller.show()

  // The pre-reset show settling must not release the newer show's guard.
  firstRead.reject(new Error('Old token read failed'))
  await expect(firstShow).rejects.toThrow('Old token read failed')
  expect(controller.show()).toBe(secondShow)
  // Nor clear the newer read: init() joins it instead of reading again.
  const sameInit = controller.init()
  expect(reads).toHaveLength(1)

  const currentError = new Error('Current token read failed')
  secondRead.reject(currentError)
  await expect(secondShow).rejects.toBe(currentError)
  await expect(sameInit).rejects.toBe(currentError)
  // Released, and the failed read isn't cached: this call reads again.
  const thirdShow = controller.show()
  expect(thirdShow).not.toBe(secondShow)
  const retryError = new Error('Retried token read failed')
  thirdRead.reject(retryError)
  await expect(thirdShow).rejects.toBe(retryError)
})

it('ignores a token read that settles after reset()', async () => {
  using uppy = new Core()
  const firstRead = Promise.withResolvers<string | null>()
  const reads = [firstRead.promise, new Promise<string | null>(() => {})]
  const { controller, getState } = setup(uppy, () => reads.shift()!)

  const firstShow = controller.show()
  controller.reset()
  controller.show()

  firstRead.resolve('old-token')
  // Resolves rather than rejects: the hooks call init() unhandled.
  await expect(firstShow).resolves.toBeUndefined()
  expect(getState()).toEqual({ accessToken: undefined, loading: false })
})

it('a show reset while scripts load leaves the next flow alone', async () => {
  using uppy = new Core()
  const coldPicker = await vi.importActual<typeof googlePicker>(
    '../lib/companion-client/googlePicker.js?cold',
  )
  const scripts: HTMLScriptElement[] = []
  vi.spyOn(document.head, 'appendChild').mockImplementation((node) => {
    scripts.push(node as HTMLScriptElement)
    return node
  })
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('no network'))
  onTestFinished(() => {
    vi.restoreAllMocks()
  })
  const { controller, getState } = setup(
    uppy,
    async () => 'token',
    'photos',
    coldPicker,
  )

  const first = controller.show()
  await vi.waitFor(() => expect(scripts).toHaveLength(2))
  controller.reset()
  controller.show() // the next flow, left waiting on its own scripts
  await vi.waitFor(() => expect(scripts).toHaveLength(4))
  for (const script of scripts.slice(0, 2)) {
    script.dispatchEvent(new Event('load'))
  }
  await first

  expect(fetchSpy).not.toHaveBeenCalled()
  expect(getState()).toEqual({ accessToken: 'token', loading: true })
})

it.each([
  ['drive', 'drive.file'],
  ['photos', 'photospicker.mediaitems.readonly'],
] as const)('requests only the %s picker scope', async (pickerType, scope) => {
  using uppy = new Core()
  using _scripts = vi
    .spyOn(document.head, 'appendChild')
    .mockImplementation((node) => {
      node.dispatchEvent(new Event('load'))
      return node
    })
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  vi.stubGlobal('gapi', {
    load: (_name: string, ready: () => void) => ready(),
    client: { load: async () => {} },
  })
  const initTokenClient = vi.fn(({ callback }) => ({
    requestAccessToken: () => callback({ error: 'access_denied' }),
  }))
  vi.stubGlobal('google', { accounts: { oauth2: { initTokenClient } } })

  const { controller } = setup(uppy, async () => null, pickerType)
  await controller.show()

  expect(initTokenClient).toHaveBeenCalledWith(
    expect.objectContaining({
      scope: `https://www.googleapis.com/auth/${scope}`,
      include_granted_scopes: false,
    }),
  )
})

function stubGoogleScripts() {
  vi.spyOn(document.head, 'appendChild').mockImplementation((node) => {
    node.dispatchEvent(new Event('load'))
    return node
  })
  vi.stubGlobal('gapi', {
    load: (_name: string, ready: () => void) => ready(),
    client: { load: async () => {} },
  })
  onTestFinished(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
}

function stubDrivePicker() {
  const setOAuthToken = vi.fn()
  const picker = { setVisible: vi.fn(), dispose: vi.fn() }
  class DocsView {
    setIncludeFolders() {
      return this
    }
    setSelectFolderEnabled() {
      return this
    }
    setMode() {
      return this
    }
  }
  class PickerBuilder {
    enableFeature() {
      return this
    }
    setDeveloperKey() {
      return this
    }
    setAppId() {
      return this
    }
    setOAuthToken(token: string) {
      setOAuthToken(token)
      return this
    }
    addView() {
      return this
    }
    setCallback() {
      return this
    }
    build() {
      return picker
    }
  }
  return {
    setOAuthToken,
    picker,
    pickerApi: {
      PickerBuilder,
      DocsView,
      Feature: { NAV_HIDDEN: 'nav', MULTISELECT_ENABLED: 'multi' },
      ViewId: { DOCS: 'docs' },
      DocsViewMode: { LIST: 'list' },
      Action: { PICKED: 'picked', ERROR: 'error' },
    },
  }
}

it('switchAccount requests prompt select_account for drive and updates the stored token', async () => {
  using uppy = new Core()
  stubGoogleScripts()
  const { setOAuthToken, pickerApi } = stubDrivePicker()
  const requestAccessToken = vi.fn()
  const initTokenClient = vi.fn(({ callback }) => ({
    requestAccessToken: (opts: unknown) => {
      requestAccessToken(opts)
      callback({ access_token: 'account-2-token' })
    },
  }))
  vi.stubGlobal('google', {
    accounts: { oauth2: { initTokenClient } },
    picker: pickerApi,
  })
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response('{}', { status: 200 }),
  )

  const { controller, getState, setItem, removeItem } = setup(
    uppy,
    async () => 'account-1-token',
    'drive',
  )
  await controller.init()
  expect(getState().accessToken).toBe('account-1-token')

  await controller.switchAccount()

  expect(requestAccessToken).toHaveBeenCalledWith({ prompt: 'select_account' })
  expect(setOAuthToken).toHaveBeenCalledWith('account-2-token')
  expect(setItem).toHaveBeenLastCalledWith(
    'uppy:google-drive-picker:accessToken',
    'account-2-token',
  )
  expect(removeItem).not.toHaveBeenCalled()
  expect(getState()).toEqual({
    accessToken: 'account-2-token',
    loading: false,
  })
})

function stubPhotosSessionsFetch(pollInterval = '60s') {
  const sessionAuthHeaders: string[] = []
  let sessionCount = 0
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation((input, init) => {
      const url = String(input)
      if (url.endsWith('/v1/sessions') && init?.method === 'post') {
        sessionCount += 1
        const headers = new Headers(init.headers)
        sessionAuthHeaders.push(headers.get('authorization') ?? '')
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: `session-${sessionCount}`,
              pickerUri: `https://photos.example.com/session-${sessionCount}`,
              pollingConfig: { pollInterval, timeoutIn: '60s' },
              mediaItemsSet: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
      }
      return Promise.resolve(
        new Response(JSON.stringify({ mediaItemsSet: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
    })
  return {
    fetchSpy,
    sessionAuthHeaders,
    getSessionCount: () => sessionCount,
  }
}

it('switchAccount drops the previous photos picking session before storing the new token', async () => {
  using uppy = new Core()
  stubGoogleScripts()
  const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
  const { sessionAuthHeaders } = stubPhotosSessionsFetch()
  const requestAccessToken = vi.fn()
  vi.stubGlobal('google', {
    accounts: {
      oauth2: {
        initTokenClient: ({
          callback,
        }: {
          callback: (r: unknown) => void
        }) => ({
          requestAccessToken: (opts: unknown) => {
            requestAccessToken(opts)
            callback({ access_token: 'account-2-token' })
          },
        }),
      },
    },
  })

  const { controller, getState, setItem } = setup(
    uppy,
    async () => 'account-1-token',
    'photos',
  )
  await controller.show()
  expect(openSpy).toHaveBeenLastCalledWith(
    'https://photos.example.com/session-1',
  )

  await controller.switchAccount()

  expect(requestAccessToken).toHaveBeenCalledWith({ prompt: 'select_account' })
  expect(sessionAuthHeaders).toEqual([
    'Bearer account-1-token',
    'Bearer account-2-token',
  ])
  expect(openSpy).toHaveBeenLastCalledWith(
    'https://photos.example.com/session-2',
  )
  expect(setItem).toHaveBeenLastCalledWith(
    'uppy:google-photos-picker:accessToken',
    'account-2-token',
  )
  expect(getState()).toEqual({
    accessToken: 'account-2-token',
    loading: false,
  })
})

it.each([
  [
    'popup_closed',
    ({ error_callback }: { error_callback: (e: unknown) => void }) =>
      error_callback(
        Object.assign(new Error('closed'), { type: 'popup_closed' }),
      ),
  ],
  [
    'access_denied',
    ({ callback }: { callback: (r: unknown) => void }) =>
      callback({ error: 'access_denied' }),
  ],
  [
    'missing_token',
    ({ callback }: { callback: (r: unknown) => void }) => callback({}),
  ],
] as const)(
  'switchAccount keeps existing token and photos session on %s',
  async (_label, failAuth) => {
    using uppy = new Core()
    stubGoogleScripts()
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    const { getSessionCount } = stubPhotosSessionsFetch()
    vi.stubGlobal('google', {
      accounts: {
        oauth2: {
          initTokenClient: (config: {
            callback: (r: unknown) => void
            error_callback: (e: unknown) => void
          }) => ({
            requestAccessToken: () => failAuth(config),
          }),
        },
      },
    })

    const { controller, getState, removeItem } = setup(
      uppy,
      async () => 'account-1-token',
      'photos',
    )
    await controller.show()
    expect(getSessionCount()).toBe(1)

    await controller.switchAccount()

    expect(removeItem).not.toHaveBeenCalled()
    expect(getState()).toEqual({
      accessToken: 'account-1-token',
      loading: false,
    })

    // Existing picking session was preserved, so reopening reuses session-1.
    await controller.show()
    expect(getSessionCount()).toBe(1)
    expect(openSpy).toHaveBeenLastCalledWith(
      'https://photos.example.com/session-1',
    )
  },
)

it('switchAccount retries with select_account on InvalidTokenError and keeps old token if retry is closed', async () => {
  using uppy = new Core()
  stubGoogleScripts()
  const { setOAuthToken, pickerApi } = stubDrivePicker()
  const prompts: string[] = []
  let authCall = 0
  let closeRetry = false
  vi.stubGlobal('google', {
    accounts: {
      oauth2: {
        initTokenClient: ({
          callback,
          error_callback,
        }: {
          callback: (r: unknown) => void
          error_callback: (e: unknown) => void
        }) => ({
          requestAccessToken: (opts: { prompt: string }) => {
            authCall += 1
            prompts.push(opts.prompt)
            if (authCall === 1) {
              callback({ access_token: 'invalid-token' })
            } else if (closeRetry) {
              error_callback(
                Object.assign(new Error('closed'), { type: 'popup_closed' }),
              )
            } else {
              callback({ access_token: 'account-2-token' })
            }
          },
        }),
      },
    },
    picker: pickerApi,
  })
  vi.spyOn(globalThis, 'fetch').mockImplementation((input) =>
    Promise.resolve(
      new Response('{}', {
        status: String(input).includes('invalid-token') ? 401 : 200,
      }),
    ),
  )

  const { controller, getState, setItem, removeItem } = setup(
    uppy,
    async () => 'account-1-token',
    'drive',
  )
  await controller.init()
  vi.mocked(setItem).mockClear()

  closeRetry = true
  await controller.switchAccount()
  expect(prompts).toEqual(['select_account', 'select_account'])
  expect(setItem).not.toHaveBeenCalled()
  expect(removeItem).not.toHaveBeenCalled()
  expect(getState()).toEqual({
    accessToken: 'account-1-token',
    loading: false,
  })

  authCall = 0
  prompts.length = 0
  closeRetry = false
  await controller.switchAccount()
  expect(prompts).toEqual(['select_account', 'select_account'])
  expect(setOAuthToken).toHaveBeenCalledWith('account-2-token')
  expect(setItem).toHaveBeenLastCalledWith(
    'uppy:google-drive-picker:accessToken',
    'account-2-token',
  )
  expect(getState()).toEqual({
    accessToken: 'account-2-token',
    loading: false,
  })
})

it('switchAccount keeps existing token and photos session when opening fails', async () => {
  using uppy = new Core()
  stubGoogleScripts()
  const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
  let sessionCount = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    if (String(input).endsWith('/v1/sessions') && init?.method === 'post') {
      sessionCount += 1
      if (sessionCount === 2) {
        return Promise.resolve(new Response('boom', { status: 500 }))
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: `session-${sessionCount}`,
            pickerUri: `https://photos.example.com/session-${sessionCount}`,
            pollingConfig: { pollInterval: '60s', timeoutIn: '60s' },
            mediaItemsSet: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
    }
    return Promise.resolve(
      new Response(JSON.stringify({ mediaItemsSet: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
  })
  vi.stubGlobal('google', {
    accounts: {
      oauth2: {
        initTokenClient: ({
          callback,
        }: {
          callback: (r: unknown) => void
        }) => ({
          requestAccessToken: () =>
            callback({ access_token: 'account-2-token' }),
        }),
      },
    },
  })

  const { controller, getState, setItem, removeItem } = setup(
    uppy,
    async () => 'account-1-token',
    'photos',
  )
  await controller.show()
  vi.mocked(setItem).mockClear()

  await controller.switchAccount()

  expect(setItem).not.toHaveBeenCalled()
  expect(removeItem).not.toHaveBeenCalled()
  expect(getState()).toEqual({
    accessToken: 'account-1-token',
    loading: false,
  })
  expect(openSpy).toHaveBeenLastCalledWith(
    'https://photos.example.com/session-1',
  )
})

it('ignores a stale photos poll that settles after switchAccount', async () => {
  using uppy = new Core()
  stubGoogleScripts()
  vi.spyOn(window, 'open').mockReturnValue(null)
  const addFilesSpy = vi.spyOn(uppy, 'addFiles')
  const stalePoll = Promise.withResolvers<Response>()
  const stalePollStarted = Promise.withResolvers<void>()
  let sessionCount = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = String(input)
    if (url.endsWith('/v1/sessions') && init?.method === 'post') {
      sessionCount += 1
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: `session-${sessionCount}`,
            pickerUri: `https://photos.example.com/session-${sessionCount}`,
            pollingConfig: { pollInterval: '0.02s', timeoutIn: '60s' },
            mediaItemsSet: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
    }
    if (url.includes('/v1/sessions/session-1')) {
      stalePollStarted.resolve()
      return stalePoll.promise
    }
    return Promise.resolve(
      new Response(JSON.stringify({ mediaItemsSet: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
  })
  vi.stubGlobal('google', {
    accounts: {
      oauth2: {
        initTokenClient: ({
          callback,
        }: {
          callback: (r: unknown) => void
        }) => ({
          requestAccessToken: () =>
            callback({ access_token: 'account-2-token' }),
        }),
      },
    },
  })

  const { controller, getState } = setup(
    uppy,
    async () => 'account-1-token',
    'photos',
  )
  await controller.show()
  await stalePollStarted.promise

  await controller.switchAccount()
  expect(sessionCount).toBe(2)

  // Stale session-1 poll finishes after switching to session-2.
  stalePoll.resolve(
    new Response(JSON.stringify({ mediaItemsSet: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  )
  await Promise.resolve()
  await Promise.resolve()

  expect(addFilesSpy).not.toHaveBeenCalled()
  expect(getState()).toEqual({
    accessToken: 'account-2-token',
    loading: false,
  })

  // session-2 was not wiped by the stale session-1 poll.
  await controller.show()
  expect(sessionCount).toBe(2)
})

it('shares pendingShow across switchAccount and show and ignores stale auth after reset', async () => {
  using uppy = new Core()
  stubGoogleScripts()
  const { pickerApi } = stubDrivePicker()
  const pendingCallbacks: Array<(r: unknown) => void> = []
  vi.stubGlobal('google', {
    accounts: {
      oauth2: {
        initTokenClient: ({
          callback,
        }: {
          callback: (r: unknown) => void
        }) => ({
          requestAccessToken: () => {
            pendingCallbacks.push(callback)
          },
        }),
      },
    },
    picker: pickerApi,
  })
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response('{}', { status: 200 }))

  const reads = [
    Promise.resolve('account-1-token'),
    new Promise<string | null>(() => {}),
  ]
  const { controller, getState, setItem, removeItem } = setup(
    uppy,
    () => reads.shift()!,
    'drive',
  )
  await controller.init()
  vi.mocked(setItem).mockClear()

  const switching = controller.switchAccount()
  expect(controller.show()).toBe(switching)
  await vi.waitFor(() => expect(pendingCallbacks).toHaveLength(1))

  controller.reset()
  const secondShow = controller.show()
  expect(controller.switchAccount()).toBe(secondShow)
  pendingCallbacks[0]({ access_token: 'stale-switched-token' })
  await switching

  expect(fetchSpy).not.toHaveBeenCalled()
  expect(setItem).not.toHaveBeenCalled()
  expect(removeItem).not.toHaveBeenCalled()
  expect(getState()).toEqual({ accessToken: undefined, loading: false })
})

it('GooglePickerView renders Switch account next to Log out and invokes prompt select_account', async () => {
  using uppy = new Core()
  stubGoogleScripts()
  const { pickerApi } = stubDrivePicker()
  const prompts: string[] = []
  vi.stubGlobal('google', {
    accounts: {
      oauth2: {
        initTokenClient: ({
          callback,
        }: {
          callback: (r: unknown) => void
        }) => ({
          requestAccessToken: (opts: { prompt: string }) => {
            prompts.push(opts.prompt)
            callback({ access_token: 'switched-token' })
          },
        }),
      },
    },
    picker: pickerApi,
  })
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response('{}', { status: 200 }),
  )

  const container = document.createElement('div')
  document.body.appendChild(container)
  onTestFinished(() => {
    render(null, container)
    container.remove()
  })

  let state: GooglePickerState = { accessToken: undefined, loading: false }
  const getPluginState = () => state
  const setPluginState = (patch: Partial<GooglePickerState>) => {
    state = { ...state, ...patch }
    // Mimic Uppy emitting state-update so createGooglePickerStoreAdapter notifies useSyncExternalStore.
    uppy.emit('state-update', uppy.getState(), uppy.getState(), {
      plugins: { GoogleDrivePicker: state },
    } as Record<string, unknown>)
  }
  const storage: AsyncStore = {
    getItem: async () => 'initial-token',
    setItem: async () => {},
    removeItem: async () => {},
  }
  const i18n = (key: string) =>
    key === 'pluginNameGoogleDrivePicker' ? 'Google Drive' : uppy.i18n(key)

  render(
    h(GooglePickerView, {
      uppy,
      pickerType: 'drive',
      clientId: 'client-id',
      apiKey: 'api-key',
      appId: 'app-id',
      requestClientId: 'GoogleDrivePicker',
      companionUrl: 'https://companion.example.com',
      i18n: i18n as typeof uppy.i18n,
      getPluginState,
      setPluginState,
      storage,
    }),
    container,
  )

  await vi.waitFor(() => {
    const labels = [...container.querySelectorAll('button')].map((b) =>
      b.textContent?.trim(),
    )
    expect(labels).toEqual(['Pick files', 'Switch account', 'Log out'])
  })

  const switchButton = [...container.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === 'Switch account',
  )!
  switchButton.click()

  await vi.waitFor(() => {
    expect(prompts).toEqual(['select_account'])
  })
})

it('GooglePickerView renders Switch account for photos picker', async () => {
  using uppy = new Core()
  stubGoogleScripts()
  vi.spyOn(window, 'open').mockReturnValue(null)
  stubPhotosSessionsFetch()
  vi.stubGlobal('google', {
    accounts: {
      oauth2: {
        initTokenClient: ({
          callback,
        }: {
          callback: (r: unknown) => void
        }) => ({
          requestAccessToken: () => callback({ access_token: 'photos-token' }),
        }),
      },
    },
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  onTestFinished(() => {
    render(null, container)
    container.remove()
  })

  let state: GooglePickerState = { accessToken: undefined, loading: false }
  const getPluginState = () => state
  const setPluginState = (patch: Partial<GooglePickerState>) => {
    state = { ...state, ...patch }
    uppy.emit('state-update', uppy.getState(), uppy.getState(), {
      plugins: { GooglePhotosPicker: state },
    } as Record<string, unknown>)
  }
  const storage: AsyncStore = {
    getItem: async () => 'initial-token',
    setItem: async () => {},
    removeItem: async () => {},
  }
  const i18n = (key: string) =>
    key === 'pluginNameGooglePhotosPicker' ? 'Google Photos' : uppy.i18n(key)

  render(
    h(GooglePickerView, {
      uppy,
      pickerType: 'photos',
      clientId: 'client-id',
      requestClientId: 'GooglePhotosPicker',
      companionUrl: 'https://companion.example.com',
      i18n: i18n as typeof uppy.i18n,
      getPluginState,
      setPluginState,
      storage,
    }),
    container,
  )

  await vi.waitFor(() => {
    const labels = [...container.querySelectorAll('button')].map((b) =>
      b.textContent?.trim(),
    )
    expect(labels).toEqual(['Pick photos', 'Switch account', 'Log out'])
  })
})
