import { GatewayTransportError, JsonRpcGatewayError } from '@hermes/shared'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { HermesConnection } from '@/global'
import { en } from '@/i18n/en'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $notifications, clearNotifications } from '@/store/notifications'
import { reconcileOwnerQueues } from '@/store/owner-queue-reconcile'
import { journaledPendingSessions, readPendingSubmissions, reconcilePendingSubmissions } from '@/store/pending-submissions'
import { $activeGatewayProfile } from '@/store/profile'
import { $connection, $selectedStoredSessionId, $sessions } from '@/store/session'
import { $sessionStates } from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'

import { storedJournal } from './prepared-submissions-test-utils'
import { useSubmitPrompt } from './submit'
import type { GatewayRequest } from './utils'

const noteSentMessage = vi.hoisted(() => vi.fn())

vi.mock('@/store/ia-first-result', () => ({ noteSentMessage }))

vi.mock('@/store/gateway', async original => ({
  ...(await original<Record<string, unknown>>()),
  retainGatewayForSessionTurn: vi.fn(async () => () => undefined)
}))

type ClientSessionState = ReturnType<typeof createClientSessionState>

beforeEach(() => {
  window.localStorage.clear()
  $sessions.set([])
  $sessionStates.set({})
  $connection.set(null)
  $activeGatewayProfile.set('default')
  clearNotifications()
  noteSentMessage.mockClear()
})

afterEach(() => {
  cleanup()
  $selectedStoredSessionId.set(null)
  $shellChoice.set(null)
  vi.restoreAllMocks()
})

function refusedSend(answer: (params: Record<string, unknown>) => unknown = refuse) {
  let state: ClientSessionState = createClientSessionState()

  const requestGateway = vi.fn(
    async (method: string, params?: Record<string, unknown>) =>
      (method === 'prompt.submit' ? answer(params ?? {}) : {}) as never
  )

  const deps = {
    activeSessionIdRef: { current: 'runtime-a' as string | null },
    selectedStoredSessionIdRef: { current: 'stored-a' as string | null },
    busyRef: { current: false },
    copy: en.desktop,
    createBackendSessionForSend: vi.fn(async () => null),
    getRoutedStoredSessionId: () => null,
    getRuntimeIdForStoredSession: () => 'runtime-a',
    getRouteToken: () => 'same-route',
    requestGateway: requestGateway as GatewayRequest,
    runtimeIdByStoredSessionIdRef: { current: new Map([['stored-a', 'runtime-a']]) },
    resumeStoredSession: vi.fn(),
    syncAttachmentsForSubmit: vi.fn(async (sessionId: string) => ({ sessionId, attachments: [] })),
    updateSessionState: vi.fn((_sid: string, updater: (s: ClientSessionState) => ClientSessionState) => {
      state = updater(state)

      return state
    })
  }

  const { result } = renderHook(() => useSubmitPrompt(deps as never))

  return { result, state: () => state }
}

function refuse(): never {
  throw new JsonRpcGatewayError('Invalid params', { code: 4000 })
}

const failureToasts = () => $notifications.get().filter(item => item.title === en.desktop.promptFailed)

// The composer stashes a typed send and loads it back on refusal (use-composer-submit), so a refused
// composer send must leave exactly one copy of the words and one error surface.
it('redesign: a refused composer send rolls back whole, leaving the toast as its one error surface', async () => {
  $shellChoice.set(true)
  const { result, state } = refusedSend()

  await act(async () => {
    expect(await result.current('reply with pong', { composerScope: 'stored-a', submission_id: 's-1' })).toBe(false)
  })

  expect(state().messages.filter(message => message.role === 'user')).toHaveLength(0)
  expect(state().messages.some(message => message.error)).toBe(false)
  expect(state().busy).toBe(false)
  expect(failureToasts()).toHaveLength(1)
  expect(journaledPendingSessions()).toEqual([])
})

it.each(['submit reply', 'first event'])('reattaches the background chat after losing the %s without resending', async lost => {
  $connection.set({ mode: 'local', wsUrl: 'ws://127.0.0.1:9/api/ws?native_dial=browser' } as HermesConnection)
  const submit = vi.fn(() => {
    if (lost === 'submit reply') {
      throw new GatewayTransportError('disconnected', 'Hermes gateway connection closed')
    }

    return { submission_id: 'send-a', status: 'queued' }
  })
  const { result, state } = refusedSend(submit)
  const onDeliveryUnknown = vi.fn()

  await act(async () => {
    expect(await result.current('keep running', { submission_id: 'send-a', onDeliveryUnknown })).toBe(lost === 'first event')
  })

  $selectedStoredSessionId.set('stored-b')
  const resume = vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({
    info: { pending_submissions: [{ admission_id: 'send-a', status: 'started' }] }
  }) as never)
  await reconcileOwnerQueues(resume)

  expect(resume.mock.calls.map(([method, params]) => [method, params?.session_id])).toEqual([['session.resume', 'stored-a']])
  expect(readPendingSubmissions('stored-a')['send-a'].status).toBe('started')
  expect(submit).toHaveBeenCalledTimes(1)
  expect(onDeliveryUnknown).toHaveBeenCalledTimes(lost === 'submit reply' ? 1 : 0)
  expect(Object.values(storedJournal()).map(entry => entry.id)).toEqual(lost === 'submit reply' ? ['send-a'] : [])
  expect(state().messages.some(message => message.error)).toBe(false)
  expect(failureToasts()).toHaveLength(0)
})

it('an empty snapshot ends the watch but still allows an explicit retry under the original id', async () => {
  const submit = vi.fn()
    .mockRejectedValueOnce(new GatewayTransportError('disconnected', 'Hermes gateway connection closed'))
    .mockResolvedValueOnce({ submission_id: 'retry-a', status: 'queued' })
  const { result } = refusedSend(submit)
  const send = () => result.current('try again', { submission_id: 'retry-a' })

  await act(async () => {
    expect(await send()).toBe(false)
  })
  expect(journaledPendingSessions()).toEqual(['stored-a'])
  reconcilePendingSubmissions('stored-a', [])
  expect(journaledPendingSessions()).toEqual([])

  await act(async () => {
    expect(await send()).toBe(true)
  })
  expect(submit.mock.calls.map(([params]) => params.submission_id)).toEqual(['retry-a', 'retry-a'])
  expect(readPendingSubmissions('stored-a')['retry-a'].status).toBe('queued')
})

it('redesign: a send nothing gives back keeps its bubble and the in-thread error card', async () => {
  $shellChoice.set(true)
  const { result, state } = refusedSend()

  // No composerScope: a queue drain or an external request, whose words the composer does not reload.
  await act(async () => {
    expect(await result.current('reply with pong', { submission_id: 's-2' })).toBe(false)
  })

  expect(state().messages.filter(message => message.role === 'user')).toHaveLength(1)
  expect(state().messages.some(message => message.error)).toBe(true)
})

it('classic: a refused composer send keeps the bubble with its error card, as on main', async () => {
  $shellChoice.set(false)
  const { result, state } = refusedSend()

  await act(async () => {
    expect(await result.current('reply with pong', { composerScope: 'stored-a', submission_id: 's-3' })).toBe(false)
  })

  expect(state().messages.filter(message => message.role === 'user')).toHaveLength(1)
  expect(state().messages.some(message => message.error)).toBe(true)
})

// A sent message (and a newcomer's first one) is one the backend took: a refused send spends nothing.
it('counts a message only once prompt.submit acknowledges it', async () => {
  const refused = refusedSend()

  await act(async () => {
    expect(await refused.result.current('reply with pong', { submission_id: 's-4' })).toBe(false)
  })

  expect(noteSentMessage).not.toHaveBeenCalled()

  const accepted = refusedSend(params => ({ status: 'started', submission_id: params.submission_id }))

  await act(async () => {
    expect(await accepted.result.current('reply with pong', { submission_id: 's-5' })).toBe(true)
  })

  expect(noteSentMessage).toHaveBeenCalledExactlyOnceWith('sessions')
})
