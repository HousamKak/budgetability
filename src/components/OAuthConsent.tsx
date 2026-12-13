import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import type { OAuthAuthorizationDetails } from '@supabase/supabase-js'

import { AuthDialog } from '@/components/Auth'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/contexts/AuthContext'
import { supabase } from '@/lib/supabase'
import { paperTheme, paperStyles } from '@/styles'

/**
 * Supabase Auth's OAuth 2.1 server sends people here when an app (ChatGPT,
 * Claude) asks to use Budgetability for them: /oauth/consent?authorization_id=...
 * They sign in if needed, see which app is asking, and approve or deny.
 * Supabase then sends the browser back to the app with a code or an error.
 */
type Status = 'loading' | 'signin' | 'ask' | 'working' | 'error'

export function OAuthConsent() {
  const [params] = useSearchParams()
  const authorizationId = params.get('authorization_id')
  const { user, loading } = useAuth()
  const [status, setStatus] = useState<Status>('loading')
  const [details, setDetails] = useState<OAuthAuthorizationDetails | null>(null)
  const [error, setError] = useState('')
  const [authOpen, setAuthOpen] = useState(false)

  useEffect(() => {
    if (loading) return
    if (!authorizationId) {
      setError('This link is missing its authorization request. Start the connection again from the app.')
      setStatus('error')
      return
    }
    if (!supabase) {
      setError('Budgetability is not connected to its server.')
      setStatus('error')
      return
    }
    if (!user) {
      setStatus('signin')
      return
    }
    let cancelled = false
    setStatus('loading')
    supabase.auth.oauth.getAuthorizationDetails(authorizationId).then(({ data, error: err }) => {
      if (cancelled) return
      if (err || !data) {
        setError(err?.message ?? 'This authorization request was not found or has expired.')
        setStatus('error')
        return
      }
      if ('redirect_url' in data && !('authorization_id' in data)) {
        // Already approved before: go straight back to the app.
        window.location.assign(data.redirect_url)
        return
      }
      setDetails(data as OAuthAuthorizationDetails)
      setStatus('ask')
    })
    return () => {
      cancelled = true
    }
  }, [authorizationId, user, loading])

  const decide = async (approve: boolean) => {
    if (!supabase || !authorizationId) return
    setStatus('working')
    const call = approve
      ? supabase.auth.oauth.approveAuthorization(authorizationId, { skipBrowserRedirect: true })
      : supabase.auth.oauth.denyAuthorization(authorizationId, { skipBrowserRedirect: true })
    const { data, error: err } = await call
    if (err || !data?.redirect_url) {
      setError(err?.message ?? 'Could not record your answer. Try again from the app.')
      setStatus('error')
      return
    }
    window.location.assign(data.redirect_url)
  }

  const appName = details?.client.name || 'An app'
  let appHost = ''
  try {
    appHost = details ? new URL(details.redirect_uri).host : ''
  } catch {
    appHost = details?.redirect_uri ?? ''
  }

  return (
    <div className={`min-h-screen flex items-center justify-center px-4 ${paperTheme.colors.background.whiteTransparent}`}>
      <div className="relative w-full max-w-xl">
        <div className={`${paperTheme.colors.background.cardGradient} ${paperTheme.colors.borders.paper} ${paperTheme.radius.lg} p-8 shadow-xl overflow-hidden`}>
          <div className={`${paperTheme.effects.paperTexture} absolute inset-0 opacity-15 pointer-events-none ${paperTheme.radius.lg}`}></div>
          <div className={`${paperTheme.effects.tornEdge} absolute -top-1 left-6 right-6 h-3`}></div>

          <div className="relative z-10 space-y-6 text-center">
            <div className="flex justify-center">
              <div className={`${paperTheme.colors.background.sticker} ${paperTheme.radius.lg} p-4`}>
                <svg className={`w-8 h-8 ${paperTheme.colors.text.primary}`} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m13.35-.622l1.757-1.757a4.5 4.5 0 00-6.364-6.364l-4.5 4.5a4.5 4.5 0 001.242 7.244" />
                </svg>
              </div>
            </div>

            <h1 className={`text-3xl font-bold ${paperTheme.colors.text.accent} ${paperTheme.fonts.handwriting}`}>
              Connect an app
            </h1>

            {status === 'loading' && (
              <p className={`text-base sm:text-lg ${paperTheme.colors.text.secondary}`}>Checking the request...</p>
            )}

            {status === 'signin' && (
              <div className="space-y-4">
                <p className={`text-base sm:text-lg ${paperTheme.colors.text.secondary}`}>
                  Sign in to Budgetability to choose whether this app can use your budget.
                </p>
                <div className="flex justify-center">
                  <Button
                    type="button"
                    onClick={() => setAuthOpen(true)}
                    className={`${paperStyles.primaryButton} px-6 py-2 text-base`}
                  >
                    Sign in
                  </Button>
                </div>
              </div>
            )}

            {(status === 'ask' || status === 'working') && details && (
              <div className="space-y-5">
                <p className={`text-base sm:text-lg ${paperTheme.colors.text.secondary}`}>
                  <span className="font-semibold">{appName}</span> wants to use your Budgetability account.
                </p>
                <div className={`text-left text-sm ${paperTheme.colors.text.muted} space-y-2`}>
                  <p>It will be able to read and change your budgets, expenses, plans, accounts, savings and forecast, as you.</p>
                  <p>
                    Signed in as <span className="font-medium">{details.user.email}</span>
                    {appHost && (
                      <>
                        . After you answer you go back to <span className="font-medium">{appHost}</span>
                      </>
                    )}
                    .
                  </p>
                  <p>You can disconnect it at any time from the app.</p>
                </div>
                <div className="flex justify-center gap-3">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={status === 'working'}
                    onClick={() => decide(false)}
                    className="px-6 py-2 text-base"
                  >
                    Deny
                  </Button>
                  <Button
                    type="button"
                    disabled={status === 'working'}
                    onClick={() => decide(true)}
                    className={`${paperStyles.primaryButton} px-6 py-2 text-base`}
                  >
                    {status === 'working' ? 'Connecting...' : 'Allow'}
                  </Button>
                </div>
              </div>
            )}

            {status === 'error' && (
              <p className={`text-base sm:text-lg ${paperTheme.colors.text.secondary}`}>{error}</p>
            )}
          </div>
        </div>
      </div>
      <AuthDialog open={authOpen} onOpenChange={setAuthOpen} />
    </div>
  )
}
