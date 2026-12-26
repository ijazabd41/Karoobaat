'use client'

import { useState, useEffect, useRef } from 'react'
import { 
  disconnectWhatsApp,
  getQRCode, 
  initializeWhatsApp, 
  getSessionStatus,
  type WhatsAppSession 
} from '@/lib/whatsappApi'
import { CheckCircle, Loader, QrCode, RefreshCw } from './Icons'
import { Alert, ErrorAlert, Badge, Button, Skeleton } from './ui'
import { problem, type Problem } from '@/lib/errors'
import { useConfirm, useToast } from './ui/feedback'

interface WhatsAppConnectionProps {
  userUuid: string
  onConnected?: () => void
  onDisconnected?: () => void
}

type ConnectionStatus = 'disconnected' | 'initializing' | 'connecting' | 'connected' | 'error'

export default function WhatsAppConnection({ 
  userUuid, 
  onConnected,
  onDisconnected 
}: WhatsAppConnectionProps) {
  const toast = useToast()
  const confirm = useConfirm()
  const [status, setStatus] = useState<ConnectionStatus>('disconnected')
  const [disconnecting, setDisconnecting] = useState(false)
  const [qrCode, setQrCode] = useState<string | null>(null)
  const [error, setError] = useState<Problem | null>(null)
  const [session, setSession] = useState<WhatsAppSession | null>(null)
  const pollingIntervalRef = useRef<NodeJS.Timeout | null>(null)
  const statusCheckIntervalRef = useRef<NodeJS.Timeout | null>(null)
  const left = useRef(false) // the page was closed, maybe while we waited for an answer

  /** Repeat in place of what this timer did before. Asking for a QR code starts a new link, so never after leaving. */
  const repeat = (timer: typeof pollingIntervalRef, work: () => void, ms: number) => {
    if (timer.current) clearInterval(timer.current)
    timer.current = left.current ? null : setInterval(work, ms)
  }

  // Check session status
  const checkSessionStatus = async () => {
    try {
      const response = await getSessionStatus(userUuid)
      if (response.success && response.data) {
        setSession(response.data)
        
        // Update status based on WhatsApp number presence
        if (response.data.whatsapp_number) {
          setStatus((currentStatus) => {
            if (currentStatus !== 'connected') {
              setQrCode(null) // Clear QR code when connected
              if (onConnected) onConnected()
            }
            return 'connected'
          })
        } else {
          // Check if we were connected but now disconnected
          setStatus((currentStatus) => {
            if (currentStatus === 'connected') {
              if (onDisconnected) onDisconnected()
              return 'disconnected'
            }
            return currentStatus
          })
        }
      }
    } catch {
      // Checked again in a few seconds
    }
  }

  // Poll for QR code
  const pollQRCode = async () => {
    try {
      const response = await getQRCode(userUuid)
      
      // Check if already connected
      if (response.alreadyConnected && response.data?.whatsapp_number) {
        setSession({
          user_uuid: userUuid,
          whatsapp_number: response.data.whatsapp_number,
          status: 'connected'
        })
        setStatus('connected')
        setQrCode(null)
        if (onConnected) onConnected()
        
        // Stop polling
        if (pollingIntervalRef.current) {
          clearInterval(pollingIntervalRef.current)
          pollingIntervalRef.current = null
        }
        return
      }
      
      if (response.success && response.data?.qr_code) {
        setQrCode(response.data.qr_code)
        setStatus('connecting')
        setError(null)
      } else {
        // No QR code yet, but transition to connecting state if still initializing
        setStatus((currentStatus) => {
          if (currentStatus === 'initializing') {
            return 'connecting'
          }
          return currentStatus
        })
      }
    } catch {
      // No QR code yet, or the server is restarting: the next poll tries again
      // Transition to connecting state even if QR code isn't available yet
      setStatus((currentStatus) => {
        if (currentStatus === 'initializing') {
          return 'connecting'
        }
        return currentStatus
      })
    }
  }

  // Initialize WhatsApp connection
  const handleInitialize = async () => {
    try {
      setStatus('initializing')
      setError(null)
      setQrCode(null)

      // Initialize WhatsApp client
      await initializeWhatsApp(userUuid)

      // Check if already connected after initialization
      const statusResponse = await getSessionStatus(userUuid)
      if (statusResponse.success && statusResponse.data?.whatsapp_number) {
        // Already connected
        setSession(statusResponse.data)
        setStatus('connected')
        if (onConnected) onConnected()
        return
      }

      // Not connected, start polling for QR code
      // Start polling for QR code
      repeat(pollingIntervalRef, pollQRCode, 3000)
      
      // Poll immediately
      await pollQRCode()

      // Set a timeout to transition from initializing to connecting
      // If no QR code after 10 seconds, assume we're waiting for QR
      setTimeout(() => {
        setStatus((currentStatus) => {
          if (currentStatus === 'initializing') {
            return 'connecting'
          }
          return currentStatus
        })
      }, 10000)

      // Check status periodically
      repeat(statusCheckIntervalRef, checkSessionStatus, 5000)
      
    } catch (err: any) {
      setError(problem(err, 'Couldn’t start the WhatsApp connection'))
      setStatus('error')
    }
  }

  const handleDisconnect = async () => {
    const ok = await confirm({
      title: `Disconnect ${session?.whatsapp_number}?`,
      description: 'The bot stops answering on this number. Your chats, orders and settings stay here. To use it again, scan a new QR code.',
      confirmLabel: 'Disconnect',
      cancelLabel: 'Keep it',
      danger: true,
    })
    if (!ok) return
    // Asking for a QR code would start a new link
    if (pollingIntervalRef.current) {
      clearInterval(pollingIntervalRef.current)
      pollingIntervalRef.current = null
    }
    setDisconnecting(true)
    try {
      const { removed_from_phone } = await disconnectWhatsApp(userUuid)
      setSession(null)
      setQrCode(null)
      setStatus('disconnected')
      if (onDisconnected) onDisconnected()
      if (removed_from_phone) toast.success('WhatsApp disconnected')
      else toast.info('Disconnected here', 'We couldn’t reach WhatsApp. On your phone, open Settings, then Linked devices, and remove this device there too.')
    } catch (err: any) {
      toast.error('Couldn’t disconnect', err.message)
    } finally {
      setDisconnecting(false)
    }
  }

  // Refresh QR code
  const handleRefresh = async () => {
    setQrCode(null)
    setError(null)
    await pollQRCode()
  }

  // Check initial status and auto-initialize if needed
  useEffect(() => {
    left.current = false
    // Immediately check if already connected
    const checkInitialConnection = async () => {
      try {
        const response = await getSessionStatus(userUuid)
        if (response.success && response.data?.whatsapp_number) {
          setSession(response.data)
          setStatus('connected')
          setQrCode(null)
          if (onConnected) onConnected()
          return
        }
      } catch {
        // Not connected yet: start it below
      }
      
      // Try to auto-initialize if auth state exists
      try {
        await initializeWhatsApp(userUuid)
        
        // After initialization, check status
        await new Promise(resolve => setTimeout(resolve, 2000))
        const statusResponse = await getSessionStatus(userUuid)
        if (statusResponse.success && statusResponse.data?.whatsapp_number) {
          setSession(statusResponse.data)
          setStatus('connected')
          setQrCode(null)
          if (onConnected) onConnected()
          return
        }
        
        if (left.current) return
        // Not connected, start polling for QR code
        setStatus('initializing')
        repeat(pollingIntervalRef, pollQRCode, 2000)
        await pollQRCode()
        
      } catch {
        setStatus('disconnected')
      }
    }
    
    checkInitialConnection()
    
    // Set up periodic status check
    repeat(statusCheckIntervalRef, checkSessionStatus, 8000)

    return () => {
      left.current = true
      if (pollingIntervalRef.current) {
        clearInterval(pollingIntervalRef.current)
      }
      if (statusCheckIntervalRef.current) {
        clearInterval(statusCheckIntervalRef.current)
      }
    }
  }, [userUuid])

  const statusBadge: Record<string, { tone: 'ok' | 'warn' | 'danger' | 'neutral'; text: string }> = {
    connected: { tone: 'ok', text: 'Connected' },
    initializing: { tone: 'warn', text: 'Starting…' },
    connecting: { tone: 'warn', text: 'Waiting for scan' },
    error: { tone: 'danger', text: 'Connection error' },
    disconnected: { tone: 'neutral', text: 'Not connected' },
  }
  const badge = statusBadge[status] || statusBadge.disconnected

  return (
    <div className="border-t border-line pt-4">
      <div className="flex items-center justify-between gap-3 mb-4">
        <p className="text-sm font-medium text-ink">Personal WhatsApp (QR code)</p>
        <Badge tone={badge.tone} dot>{badge.text}</Badge>
      </div>

      {status === 'disconnected' && (
        <div className="text-center py-4">
          <p className="text-sm text-muted mb-4">Get a QR code, then scan it from WhatsApp on your phone.</p>
          <Button variant="primary" icon={QrCode} onClick={handleInitialize}>Show QR code</Button>
        </div>
      )}

      {(status === 'initializing' || (status === 'connecting' && !qrCode)) && (
        <div className="py-6 flex flex-col items-center gap-3">
          <Skeleton className="w-56 h-56 rounded-xl" />
          <p className="text-sm text-muted flex items-center gap-2"><Loader className="w-4 h-4 animate-spin" /> Preparing a QR code…</p>
        </div>
      )}

      {status === 'connecting' && qrCode && (
        <div className="flex flex-col sm:flex-row items-center gap-5">
          <div className="bg-white p-3 rounded-xl ring-1 ring-line shrink-0">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={qrCode} alt="WhatsApp QR code" className="w-52 h-52" />
          </div>
          <div className="text-sm text-muted space-y-3">
            <ol className="list-decimal pl-5 space-y-1.5">
              <li>Open WhatsApp on your phone</li>
              <li>Go to <strong className="text-ink">Settings → Linked devices</strong></li>
              <li>Tap <strong className="text-ink">Link a device</strong> and point the camera here</li>
            </ol>
            <Button size="sm" icon={RefreshCw} onClick={handleRefresh}>New QR code</Button>
          </div>
        </div>
      )}

      {status === 'connected' && session?.whatsapp_number && (
        <>
          <div className="flex items-center gap-3 rounded-lg bg-ok-soft text-ok-ink p-3">
            <CheckCircle className="w-5 h-5 shrink-0" />
            <p className="text-sm">Linked to <strong>{session.whatsapp_number}</strong>. The bot answers messages to this number.</p>
          </div>
          <Button className="mt-3" onClick={handleDisconnect} loading={disconnecting}>Disconnect</Button>
        </>
      )}

      {status === 'error' && (
        <div className="space-y-3">
          {error && <ErrorAlert problem={error} />}
          <Button variant="primary" icon={RefreshCw} onClick={handleInitialize}>Try again</Button>
        </div>
      )}
    </div>
  )
}
