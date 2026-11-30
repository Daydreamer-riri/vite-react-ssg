// @vitest-environment jsdom
import type { RouteRecord, ViteReactSSGContext } from '../../src/types'
import React from 'react'
import { Outlet } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ViteReactSSG } from '../../src/client'
import { hydrate, render } from '../../src/pollfill/react-helper'

vi.mock('../../src/pollfill/react-helper', () => ({
  hydrate: vi.fn(),
  render: vi.fn(),
}))

let router: ViteReactSSGContext<true>['router'] | undefined

function Page(): React.ReactNode {
  return React.createElement('h1', null, 'Example page')
}

function start(lazy: RouteRecord['lazy'], parentLazy?: RouteRecord['lazy']) {
  const page: RouteRecord = {
    id: 'page',
    path: 'example',
    lazy,
    errorElement: React.createElement('p', null, 'The page failed to load'),
  }
  const parent: RouteRecord = {
    id: 'root',
    path: '/',
    ...(parentLazy ? { lazy: parentLazy } : { Component: Outlet }),
    children: [page],
  }
  const setup = vi.fn((context: ViteReactSSGContext<true>) => {
    router = context.router
  })
  ViteReactSSG({ routes: [parent] }, setup)
  return { setup, page, parent }
}

beforeEach(() => {
  vi.clearAllMocks()
  window.history.replaceState(null, '', '/example')
  document.body.innerHTML = '<div id="root" data-server-rendered="true"><h1>Example page</h1></div>'
  // Keep manifest fetching out of the startup tests without replacing React Router.
  window.__VITE_REACT_SSG_STATIC_LOADER_MANIFEST__ = { '/example': '/example-data.json' }
  window.__VITE_REACT_SSG_STATIC_LOADER_DATA__ = { '/example': { root: null, page: null } }
  vi.stubGlobal('fetch', vi.fn(() => {
    throw new Error('Unexpected network request')
  }))
})

afterEach(() => {
  router?.dispose()
  router = undefined
  Reflect.deleteProperty(window, '__VITE_REACT_SSG_CONTEXT__')
  Reflect.deleteProperty(window, '__VITE_REACT_SSG_STATIC_LOADER_MANIFEST__')
  Reflect.deleteProperty(window, '__VITE_REACT_SSG_STATIC_LOADER_DATA__')
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('initial lazy routes', () => {
  it('keeps successful prerenders on the hydration path', async () => {
    const lazy = vi.fn(async () => ({ Component: Page }))
    const { setup, page } = start(lazy)

    await vi.waitFor(() => expect(hydrate).toHaveBeenCalledTimes(1))
    expect(render).not.toHaveBeenCalled()
    expect(setup).toHaveBeenCalledTimes(1)
    expect(lazy).toHaveBeenCalledTimes(1)
    expect(page.Component).toBe(Page)
    expect(page.lazy).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('still renders a shell without a prerender marker', async () => {
    document.body.innerHTML = '<div id="root"></div>'
    start(async () => ({ Component: Page }))

    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1))
    expect(hydrate).not.toHaveBeenCalled()
  })

  it('passes the original failure to the router instead of abandoning initialization', async () => {
    const error = new TypeError('Importing a module script failed.')
    const lazy = vi.fn(async () => {
      throw error
    })
    const { setup } = start(lazy)

    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(router?.state.errors?.page).toBe(error))
    expect(hydrate).not.toHaveBeenCalled()
    expect(setup).toHaveBeenCalledTimes(1)
    expect(lazy).toHaveBeenCalledTimes(1)
  })

  it('does not lose a failed CSS preload by calling the original lazy function again', async () => {
    // Vite marks preloaded dependencies as seen before they settle. A second call can import
    // the component successfully while skipping a stylesheet whose first request failed.
    const error = new Error('Unable to preload CSS for /assets/page.css')
    const lazy = vi.fn(async () => ({ Component: Page })).mockRejectedValueOnce(error)
    start(lazy)

    await vi.waitFor(() => expect(router?.state.errors?.page).toBe(error))
    expect(render).toHaveBeenCalledTimes(1)
    expect(hydrate).not.toHaveBeenCalled()
    expect(lazy).toHaveBeenCalledTimes(1)
  })

  it('waits for the other matched imports before the router snapshots their routes', async () => {
    let resolveParent!: (module: { Component: typeof Outlet }) => void
    const parentLazy = vi.fn(() => new Promise<{ Component: typeof Outlet }>(resolve => {
      resolveParent = resolve
    }))
    const error = new TypeError('Failed to fetch dynamically imported module')
    const { setup, parent } = start(async () => {
      throw error
    }, parentLazy)

    await new Promise(resolve => setTimeout(resolve, 0))
    expect(setup).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()
    expect(hydrate).not.toHaveBeenCalled()

    resolveParent({ Component: Outlet })
    await vi.waitFor(() => expect(router?.state.errors?.page).toBe(error))
    expect(render).toHaveBeenCalledTimes(1)
    expect(setup).toHaveBeenCalledTimes(1)
    expect(parentLazy).toHaveBeenCalledTimes(1)
    expect(parent.Component).toBe(Outlet)
    expect(parent.lazy).toBeUndefined()
  })
})
