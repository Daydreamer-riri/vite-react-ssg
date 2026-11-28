import type {
  RouteRecord,
  RouterOptions,
  ViteReactSSGClientOptions,
  ViteReactSSGContext,
} from '../types'
import React from 'react'
import { HelmetProvider } from 'react-helmet-async'
import {
  createBrowserRouter,
  matchRoutes,
  RouterProvider,
} from 'react-router-dom'
import { hydrate, render } from '../pollfill/react-helper'
import { documentReady } from '../utils/document-ready'
import { joinUrlSegments, stripBase, withLeadingSlash } from '../utils/path'
import { convertRoutesToDataRoutes } from '../utils/remix-router'
import { deserializeState } from '../utils/state'
import { fetchStaticLoaderData, loadDocument } from '../utils/static-loader-data'

export * from '../types'

export function ViteReactSSG(
  routerOptions: RouterOptions,
  fn?: (context: ViteReactSSGContext<true>) => Promise<void> | void,
  options: ViteReactSSGClientOptions = {},
) {
  const {
    transformState,
    rootContainer = '#root',
    ssrWhenDev,
    getStyleCollector = null,
  } = options

  if (process.env.NODE_ENV === 'development' && ssrWhenDev !== undefined) {
    console.warn(
      '[vite-react-ssg] `ssrWhenDev` option is no longer needed. If you want to use csr, just replace `vite-react-ssg dev` with `vite`.',
    )
  }

  const isClient = typeof window !== 'undefined'

  const BASE_URL = routerOptions.basename ?? '/'
  const { v7_startTransition = true, ...routerFeature }
    = routerOptions.future ?? {}

  async function createRoot(client = false, routePath?: string) {
    const createRouter = routerOptions.customCreateRouter ?? createBrowserRouter
    const browserRouter = client
      ? createRouter(
          convertRoutesToDataRoutes(
            routerOptions.routes,
            transformStaticLoaderRoute,
          ),
          { basename: BASE_URL, future: routerFeature },
        )
      : undefined

    const appRenderCallbacks: Function[] = []
    const onSSRAppRendered = client
      ? () => {}
      : (cb: Function) => appRenderCallbacks.push(cb)
    const triggerOnSSRAppRendered = () => {
      return Promise.all(appRenderCallbacks.map(cb => cb()))
    }
    const context: ViteReactSSGContext<true> = {
      isClient,
      routes: routerOptions.routes,
      router: browserRouter,
      routerOptions,
      onSSRAppRendered,
      triggerOnSSRAppRendered,
      initialState: {},
      transformState,
      routePath,
      base: BASE_URL,
      getStyleCollector,
      routerType: 'remix',
    }

    if (client) {
      await documentReady()
      // @ts-expect-error global variable
      context.initialState = transformState?.(window.__INITIAL_STATE__ || {}) || deserializeState(window.__INITIAL_STATE__)
    }

    await fn?.(context)

    if (!client) {
      // const route = context.routePath ?? '/'
      // context.initialState = {} // TODO:
    }

    const initialState = context.initialState

    return {
      ...context,
      initialState,
    } as ViteReactSSGContext<true>
  }

  if (isClient) {
    (async () => {
      const container
        = typeof rootContainer === 'string'
          ? document.querySelector(rootContainer)
          : rootContainer

      if (!container) {
        // @ts-expect-error global variable
        if (typeof $jsdom === 'undefined')
          console.warn('[vite-react-ssg] Root container not found.')
        return
      }

      const lazeMatches = matchRoutes(
        routerOptions.routes,
        window.location,
        BASE_URL,
      )?.filter(m => m.route.lazy)

      // Load the lazy matches and update the routes before creating your router
      // so we can hydrate the SSR-rendered content synchronously
      let initialLazyLoadFailed = false
      if (lazeMatches && lazeMatches?.length > 0) {
        const lazyResults = await Promise.allSettled(
          lazeMatches.map(async m => {
            const routeModule = await m.route.lazy!()
            Object.assign(m.route, { ...routeModule, lazy: undefined })
          }),
        )
        lazyResults.forEach((result, index) => {
          if (result.status === 'rejected') {
            initialLazyLoadFailed = true
            // Vite can mark a failed CSS preload as seen, so calling the lazy function
            // again may load the component without its styles. Give the router the
            // original failure instead, once every matched preload has settled.
            lazeMatches[index].route.lazy = async () => {
              throw result.reason
            }
          }
        })
      }

      const context = await createRoot(true)
      window.__VITE_REACT_SSG_CONTEXT__ = context

      const { router } = context
      const app = (
        <HelmetProvider>
          <RouterProvider router={router!} future={{ v7_startTransition }} />
        </HelmetProvider>
      )
      const isSSR
        = document.querySelector('[data-server-rendered=true]') !== null
      // A failed preload needs error UI that cannot hydrate the successful prerender.
      // Use render() whenever the served HTML isn't a real prerender for
      // this route. The `data-server-rendered` marker is the source of
      // truth — checking NODE_ENV in addition was actively harmful in
      // production: hosts that serve a SPA shell as the fallback for
      // unmatched URLs would always hit the `else` branch and try to
      // hydrate an empty `<div id="root">` against a non-empty client
      // tree, throwing React #418/#422 for every non-prerendered visit.
      if (initialLazyLoadFailed || !isSSR) {
        render(app, container, options)
      }
      else {
        hydrate(app, container, options)
      }
    })()
  }

  return createRoot

  function transformStaticLoaderRoute(route: RouteRecord) {
    const isSSR
      = document.querySelector('[data-server-rendered=true]') !== null
    if (!isSSR) {
      return route
    }
    const loader: RouteRecord['loader'] = async ({ request }) => {
      if (process.env.NODE_ENV === 'development') {
        const routeId = encodeURIComponent(route.id!)
        const dataQuery = `_data=${routeId}`
        const url = request.url.includes('?')
          ? `${request.url}&${dataQuery}`
          : `${request.url}?${dataQuery}`
        return fetch(url)
      }
      else {
        // The manifest and data files are named after a per-build hash. When
        // they can't be loaded, this page most likely belongs to a build that
        // has since been replaced by a new deploy, so fall back to a full page
        // load of the target URL instead of failing in the error boundary.
        // https://github.com/Daydreamer-riri/vite-react-ssg/issues/93

        // Load manifest index if not cached
        if (!window.__VITE_REACT_SSG_STATIC_LOADER_MANIFEST__) {
          const manifestUrl = joinUrlSegments(
            BASE_URL,
            `static-loader-data-manifest-${window.__VITE_REACT_SSG_HASH__}.json`,
          )
          const manifest = await fetchStaticLoaderData<Record<string, string>>(
            withLeadingSlash(manifestUrl),
          )
          if (!manifest)
            return loadDocument(request.url)
          window.__VITE_REACT_SSG_STATIC_LOADER_MANIFEST__ = manifest
        }

        const { url } = request
        let { pathname } = new URL(url)
        if (BASE_URL !== '/') {
          pathname = stripBase(pathname, BASE_URL)
        }

        const manifest = window.__VITE_REACT_SSG_STATIC_LOADER_MANIFEST__
        const dataFilePath = manifest?.[pathname]

        // No loader data for this route
        if (!dataFilePath) {
          return null
        }

        // Initialize data cache if needed
        if (!window.__VITE_REACT_SSG_STATIC_LOADER_DATA__) {
          window.__VITE_REACT_SSG_STATIC_LOADER_DATA__ = {}
        }

        // Load route data file if not cached
        if (!window.__VITE_REACT_SSG_STATIC_LOADER_DATA__[pathname]) {
          const dataUrl = joinUrlSegments(BASE_URL, dataFilePath)
          const data = await fetchStaticLoaderData<Record<string, unknown>>(
            withLeadingSlash(dataUrl),
          )
          if (!data)
            return loadDocument(request.url)
          window.__VITE_REACT_SSG_STATIC_LOADER_DATA__[pathname] = data
        }

        const routeData
          = window.__VITE_REACT_SSG_STATIC_LOADER_DATA__[pathname]?.[route.id!]
        return routeData ?? null
      }
    }
    route.loader = loader
    return route
  }
}

declare global {
  interface Window {
    /** Manifest index: route path -> data file path */
    __VITE_REACT_SSG_STATIC_LOADER_MANIFEST__: Record<string, string>
    /** Cached loader data: route path -> loader data */
    __VITE_REACT_SSG_STATIC_LOADER_DATA__: Record<
      string,
      Record<string, unknown>
    >
    __VITE_REACT_SSG_HASH__: string
    __VITE_REACT_SSG_CONTEXT__: ViteReactSSGContext<true>
  }
}

export { default as ClientOnly } from './components/ClientOnly'
export { default as Head } from './components/Head'
