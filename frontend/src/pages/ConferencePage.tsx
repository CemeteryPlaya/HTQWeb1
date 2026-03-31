import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Header } from '@/components/Header';
import { WebRTCManager, RemoteStream, QualityMetrics, WebRTCError } from '@/lib/webrtc';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { 
  Video, VideoOff, Mic, MicOff, PhoneOff, 
  MonitorPlay, Settings, Activity, ArrowLeft, Copy, Plus, LogIn
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import api from '@/api/client';
import { UserProfile } from '@/types/userProfile';
import { useToast } from '@/hooks/use-toast';

type ConferenceRuntimeConfig = {
  sfu_signaling_url: string;
  sfu_signaling_path?: string;
};

function normalizeSignalingPath(rawPath?: string): string {
  const path = (rawPath || '/ws/sfu/').trim() || '/ws/sfu/';
  return path.startsWith('/') ? path : `/${path}`;
}

function isIpV4(hostname: string): boolean {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname);
}

function isIpV6(hostname: string): boolean {
  return hostname.includes(':');
}

function isPrivateIpV4(hostname: string): boolean {
  if (!isIpV4(hostname)) return false;
  const [a, b] = hostname.split('.').map(Number);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 127) return true;
  return false;
}

function isLocalOrPrivateHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  if (!normalized) return true;
  if (normalized === 'localhost') return true;
  if (normalized.endsWith('.localhost')) return true;
  if (normalized === '::1') return true;
  if (isPrivateIpV4(normalized)) return true;
  if (isIpV6(normalized) && (normalized.startsWith('fd') || normalized.startsWith('fc'))) {
    return true;
  }
  return false;
}

function resolveSignalingUrl(
  conferenceConfig: ConferenceRuntimeConfig | undefined
): { url: string; source: 'backend' | 'origin'; reason?: string } {
  const signalingPath = normalizeSignalingPath(conferenceConfig?.sfu_signaling_path);
  const originFallbackUrl = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}${signalingPath}`;
  const rawBackendUrl = conferenceConfig?.sfu_signaling_url?.trim();

  if (!rawBackendUrl) {
    return {
      url: originFallbackUrl,
      source: 'origin',
      reason: 'backend url is empty',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawBackendUrl);
  } catch {
    return {
      url: originFallbackUrl,
      source: 'origin',
      reason: 'backend url is invalid',
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'http:') {
    parsed.protocol = 'ws:';
  } else if (protocol === 'https:') {
    parsed.protocol = 'wss:';
  } else if (protocol !== 'ws:' && protocol !== 'wss:') {
    return {
      url: originFallbackUrl,
      source: 'origin',
      reason: `unsupported protocol: ${parsed.protocol}`,
    };
  }

  const currentHostIsLocal = isLocalOrPrivateHost(window.location.hostname);
  const targetHostIsLocal = isLocalOrPrivateHost(parsed.hostname);
  if (!currentHostIsLocal && targetHostIsLocal) {
    return {
      url: originFallbackUrl,
      source: 'origin',
      reason: 'backend url points to local/private host',
    };
  }

  const currentHost = window.location.hostname.toLowerCase();
  const backendHost = parsed.hostname.toLowerCase();
  const isCurrentInstaTunnel = currentHost.endsWith('.instatunnel.my');
  const isBackendInstaTunnel = backendHost.endsWith('.instatunnel.my');
  if (isCurrentInstaTunnel && isBackendInstaTunnel && currentHost !== backendHost) {
    return {
      url: originFallbackUrl,
      source: 'origin',
      reason: `stale instatunnel host from backend (${backendHost})`,
    };
  }

  if (!parsed.pathname || parsed.pathname === '/') {
    parsed.pathname = signalingPath;
  }

  if (window.location.protocol === 'https:' && parsed.protocol === 'ws:') {
    parsed.protocol = 'wss:';
  }

  return {
    url: parsed.toString(),
    source: 'backend',
  };
}

function isCodecCompatibilityError(error: WebRTCError): boolean {
  return (
    error.code === 'SIGNALING_UNSUPPORTED_CODEC' ||
    error.code === 'NATIVE_SDP_REJECTION'
  );
}

/**
 * Single Video Tile Component
 */
const VideoTile = ({ 
  stream, 
  isLocal = false, 
  displayName, 
  isPrimary = false 
}: { 
  stream: MediaStream | null; 
  isLocal?: boolean; 
  displayName: string;
  isPrimary?: boolean;
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);

  const hasPlayableTracks =
    !!stream && stream.getTracks().some((track) => track.readyState === 'live');
  const hasLiveVideo =
    !!stream && stream.getVideoTracks().some((track) => track.readyState === 'live');

  useEffect(() => {
    const videoEl = videoRef.current;
    const audioEl = audioRef.current;

    if (!stream || !hasPlayableTracks) {
      if (videoEl) {
        videoEl.srcObject = null;
      }
      if (audioEl) {
        audioEl.srcObject = null;
      }
      return;
    }

    if (hasLiveVideo && videoEl && videoEl.srcObject !== stream) {
      videoEl.srcObject = stream;
    }
    if (!hasLiveVideo && videoEl) {
      videoEl.srcObject = null;
    }

    const mediaEl = hasLiveVideo ? videoEl : audioEl;
    if (mediaEl && mediaEl.srcObject !== stream) {
      mediaEl.srcObject = stream;
    }

    mediaEl?.play().catch(() => {
      // Autoplay blocked — user interaction needed; silently ignore.
    });

    const onTrackChange = () => {
      if (hasLiveVideo && videoEl) {
        if (videoEl.srcObject !== stream) {
          videoEl.srcObject = stream;
        }
        videoEl.play().catch(() => {});
      } else if (audioEl) {
        if (audioEl.srcObject !== stream) {
          audioEl.srcObject = stream;
        }
        audioEl.play().catch(() => {});
      }
    };

    stream.addEventListener('addtrack', onTrackChange);
    stream.addEventListener('removetrack', onTrackChange);

    return () => {
      stream.removeEventListener('addtrack', onTrackChange);
      stream.removeEventListener('removetrack', onTrackChange);
    };
  }, [hasLiveVideo, hasPlayableTracks, stream]);

  return (
    <div className={`relative bg-black rounded-xl overflow-hidden shadow-md flex items-center justify-center ${isPrimary ? 'col-span-full aspect-video max-h-[70vh]' : 'aspect-video'}`}>
      {stream && hasLiveVideo ? (
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted={isLocal}
          className={`w-full h-full object-cover ${isLocal ? 'scale-x-[-1]' : ''}`}
        />
      ) : (
        <div className="flex flex-col items-center justify-center text-gray-500">
          <div className="w-16 h-16 rounded-full bg-gray-800 flex items-center justify-center mb-2">
            <span className="text-xl font-medium text-white">
              {displayName.charAt(0).toUpperCase()}
            </span>
          </div>
        </div>
      )}
      {!isLocal && stream && hasPlayableTracks && !hasLiveVideo && (
        <audio ref={audioRef} autoPlay playsInline className="hidden" />
      )}
      
      {/* Name Badge */}
      <div className="absolute bottom-3 left-3 flex items-center gap-2">
        <Badge variant="secondary" className="bg-black/60 hover:bg-black/60 text-white border-0 backdrop-blur-sm">
          {displayName} {isLocal && '(Вы)'}
        </Badge>
        {isPrimary && (
          <Badge variant="default" className="bg-primary/90 text-primary-foreground border-0 backdrop-blur-sm">
            SFU HD
          </Badge>
        )}
      </div>
    </div>
  );
};

export const ConferencePage = () => {
  const { toast } = useToast();
  const navigate = useNavigate();
  const { roomId: roomIdFromUrl } = useParams<{ roomId?: string }>();
  const activeRoomId = (roomIdFromUrl || '').trim();
  const isRoomSelected = activeRoomId.length > 0;

  // Authentication & Profile
  const token = localStorage.getItem('access');
  const { data: userProfile } = useQuery({
    queryKey: ['profile'],
    queryFn: async () => {
      const res = await api.get<UserProfile>('v1/profile/me/');
      return res.data;
    },
    enabled: !!token,
  });

  const { data: conferenceConfig } = useQuery({
    queryKey: ['conference-config'],
    queryFn: async () => {
      const res = await api.get<ConferenceRuntimeConfig>('v1/conference/config/');
      return res.data;
    },
    enabled: !!token,
    staleTime: 5 * 60 * 1000,
  });
  
  const user = userProfile || null;
  
  // State
  const [manager, setManager] = useState<WebRTCManager | null>(null);
  const [connected, setConnected] = useState(false);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStreams, setRemoteStreams] = useState<RemoteStream[]>([]);
  const [participants, setParticipants] = useState<Map<string, string>>(new Map());
  const [metrics, setMetrics] = useState<QualityMetrics | null>(null);
  const [joinRoomInput, setJoinRoomInput] = useState('');
  const [joinedRoomId, setJoinedRoomId] = useState<string | null>(null);
  
  // Controls
  const [micEnabled, setMicEnabled] = useState(true);
  const [camEnabled, setCamEnabled] = useState(true);
  const [showStats, setShowStats] = useState(false);

  // Initialization & cleanup
  useEffect(() => {
    return () => {
      void manager?.leave();
    };
  }, [manager]);

  useEffect(() => {
    if (!connected) {
      setJoinRoomInput(activeRoomId);
    }
  }, [activeRoomId, connected]);

  useEffect(() => {
    if (!connected || !manager || !joinedRoomId) return;
    if (activeRoomId === joinedRoomId) return;

    void manager.leave();
    setManager(null);
    setConnected(false);
    setLocalStream(null);
    setRemoteStreams([]);
    setParticipants(new Map());
    setJoinedRoomId(null);
  }, [activeRoomId, connected, manager, joinedRoomId]);

  const generateRoomId = (): string => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      const parts = crypto.randomUUID().split('-');
      return `${parts[0]}-${parts[1]}`;
    }

    const randomPart = Math.random().toString(36).slice(2, 8);
    const timePart = Date.now().toString(36).slice(-4);
    return `${randomPart}-${timePart}`;
  };

  const handleCreateRoomRoute = () => {
    const newRoomId = generateRoomId();
    navigate(`/room/${newRoomId}`);
  };

  const handleGoToRoom = () => {
    const normalized = joinRoomInput.trim();
    if (!normalized) {
      toast({
        variant: 'destructive',
        description: 'Введите ID комнаты',
      });
      return;
    }

    navigate(`/room/${encodeURIComponent(normalized)}`);
  };

  const handleCopyRoomId = async () => {
    if (!activeRoomId) return;
    try {
      await navigator.clipboard.writeText(activeRoomId);
      toast({ description: 'ID комнаты скопирован' });
    } catch {
      toast({
        variant: 'destructive',
        description: 'Не удалось скопировать ID комнаты',
      });
    }
  };

  const handleJoin = async () => {
    if (!isRoomSelected) {
      toast({
        variant: 'destructive',
        description: 'Сначала создайте комнату или введите ID',
      });
      return;
    }

    if (!user) {
      toast({
        variant: 'destructive',
        description: 'Пользователь не авторизован'
      });
      return;
    }

    const signalingUrlResolution = resolveSignalingUrl(conferenceConfig);
    const signalingUrl = signalingUrlResolution.url;
    if (!signalingUrl) {
      toast({
        variant: 'destructive',
        description: 'SFU URL не получен с backend',
      });
      return;
    }
    console.info(
      `[Conference] Signaling URL resolved from ${signalingUrlResolution.source}: ${signalingUrl}` +
        (signalingUrlResolution.reason
          ? ` (fallback reason: ${signalingUrlResolution.reason})`
          : '')
    );

    const managerEvents = {
      onConnectionStateChange: (state: string) => {
        setConnected(state === 'connected');
        if (state === 'disconnected') {
          setLocalStream(null);
          setRemoteStreams([]);
          setJoinedRoomId(null);
        }
      },
      onRemoteStream: (stream: RemoteStream) => {
        setRemoteStreams((prev) => {
          const filtered = prev.filter((item) => item.consumerId !== stream.consumerId);
          return [...filtered, stream];
        });
      },
      onRemoteStreamRemoved: (consumerId: string) => {
        setRemoteStreams(prev => prev.filter(s => s.consumerId !== consumerId));
      },
      onParticipantJoined: (peerId: string, name: string) => {
        setParticipants(prev => {
          const next = new Map(prev);
          next.set(peerId, name);
          return next;
        });
        toast({
          description: `${name} присоединился к встрече`
        });
      },
      onParticipantLeft: (peerId: string) => {
        setParticipants(prev => {
          const next = new Map(prev);
          next.delete(peerId);
          return next;
        });
      },
      onQualityMetrics: (newMetrics: QualityMetrics) => {
        setMetrics(newMetrics);
      },
      onInfo: (message: string) => {
        toast({
          description: message,
        });
      },
      onCodecPolicyChanged: (policy: 'balanced' | 'vp8-only') => {
        if (policy === 'vp8-only') {
          toast({
            description: 'Оптимизация видеопотока: переключение на VP8',
          });
        }
      },
      onError: (error: WebRTCError) => {
        if (isCodecCompatibilityError(error)) {
          console.warn('[Conference] Codec compatibility issue detected:', error);
          return;
        }

        console.error(error);
        toast({
          variant: 'destructive',
          description: `Ошибка WebRTC: ${error.message}`
        });
      }
    };

    const createManager = (policy: 'balanced' | 'vp8-only') =>
      new WebRTCManager({
        signalingUrl,
        roomId: activeRoomId,
        displayName: user.firstName ? `${user.firstName} ${user.lastName || ''}` : user.email,
        initialVideoCodecPolicy: policy,
        autoVp8Fallback: false,
      }, managerEvents);

    let activeManager = createManager('balanced');
    setManager(activeManager);
    let joinResult = await activeManager.join();

    if (!joinResult.ok && isCodecCompatibilityError(joinResult.error)) {
      toast({
        description: 'Обнаружена несовместимость H.264 профиля. Повторное подключение с VP8...',
      });

      const leaveResult = await activeManager.leave();
      if (!leaveResult.ok) {
        console.warn('[Conference] Failed to leave before VP8 fallback:', leaveResult.error);
      }

      const vp8Manager = createManager('vp8-only');
      activeManager = vp8Manager;
      setManager(vp8Manager);
      joinResult = await vp8Manager.join();
    }

    if (!joinResult.ok) {
      setManager(null);
      const signalingTarget = (() => {
        try {
          const parsed = new URL(signalingUrl);
          return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
        } catch {
          return signalingUrl;
        }
      })();
      const joinErrorDetails =
        joinResult.error.code === 'SIGNALING_CONNECTION_FAILED'
          ? ` [${signalingTarget}]`
          : '';
      toast({
        variant: 'destructive',
        description: `Не удалось подключиться: ${joinResult.error.message}${joinErrorDetails}`
      });
      return;
    }

    setManager(activeManager);
    setLocalStream(joinResult.value);
    setJoinedRoomId(activeRoomId);
  };

  const handleLeave = async () => {
    if (manager) {
      const leaveResult = await manager.leave();
      if (!leaveResult.ok) {
        toast({
          variant: 'destructive',
          description: `Ошибка завершения звонка: ${leaveResult.error.message}`,
        });
      }
      setManager(null);
    }
    setConnected(false);
    setLocalStream(null);
    setRemoteStreams([]);
    setParticipants(new Map());
    setJoinedRoomId(null);
  };

  const toggleMic = () => {
    if (manager) {
      const nextValue = !micEnabled;
      const audioResult = manager.setAudioEnabled(nextValue);
      if (!audioResult.ok) {
        toast({
          variant: 'destructive',
          description: `Ошибка микрофона: ${audioResult.error.message}`,
        });
        return;
      }
      setMicEnabled(nextValue);
    }
  };

  const toggleCam = () => {
    if (manager) {
      const nextValue = !camEnabled;
      const videoResult = manager.setVideoEnabled(nextValue);
      if (!videoResult.ok) {
        toast({
          variant: 'destructive',
          description: `Ошибка камеры: ${videoResult.error.message}`,
        });
        return;
      }
      setCamEnabled(nextValue);
    }
  };

  // Group remote streams by peer — memoize to avoid re-creating MediaStream objects
  // on every render, which would break video.srcObject and cause black frames.
  const peers = React.useMemo(() => {
    const peerIds = Array.from(new Set(remoteStreams.map(s => s.peerId)));
    return peerIds.map(peerId => {
      const peerStreams = remoteStreams.filter(s => s.peerId === peerId);
      const combinedStream = new MediaStream();
      peerStreams.forEach(ps => {
        if (ps.track && ps.track.readyState === 'live') {
          combinedStream.addTrack(ps.track);
        }
      });
      return {
        peerId,
        displayName: peerStreams[0]?.displayName || 'Unknown',
        stream: combinedStream,
      };
    });
  }, [remoteStreams]);

  return (
    <div className="min-h-screen bg-background flex flex-col">
      <Header />
      <main className="flex-1 container mx-auto px-4 sm:px-6 lg:px-8 py-8 flex flex-col">
        <div className="mb-6">
          <Link
            to="/myprofile"
            className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors w-fit mb-4"
          >
            <ArrowLeft className="h-4 w-4" />
            Назад в профиль
          </Link>
          <div className="flex items-center gap-4">
            <div className="p-3 bg-primary/10 rounded-xl">
              <Video className="w-8 h-8 text-primary" />
            </div>
            <div>
              <h1 className="text-3xl font-bold font-display tracking-tight text-foreground">Видеоконференция</h1>
              <p className="text-muted-foreground mt-1 text-lg">Защищенная корпоративная видеосвязь</p>
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-6">

          {/* Lobby Card */}
          {!connected && !isRoomSelected && (
            <Card className="max-w-2xl w-full">
              <CardContent className="pt-6 flex flex-col gap-6">
                <div className="flex flex-col items-center justify-center p-8 bg-muted/30 rounded-xl border border-dashed text-center gap-3">
                  <div className="p-4 bg-primary/10 rounded-full text-primary mb-2">
                    <MonitorPlay className="w-10 h-10" />
                  </div>
                  <div>
                    <h3 className="font-semibold text-xl">Управление комнатами</h3>
                    <p className="text-muted-foreground mt-2 max-w-lg">
                      Создайте новую изолированную комнату или войдите по существующему ID.
                      Все сигнальные и медиапотоки маршрутизируются только внутри выбранной комнаты.
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <Button
                    onClick={handleCreateRoomRoute}
                    size="lg"
                    className="h-14 text-base"
                  >
                    <Plus className="w-5 h-5 mr-2" />
                    Создать комнату
                  </Button>

                  <div className="flex gap-2">
                    <Input
                      value={joinRoomInput}
                      onChange={(e) => setJoinRoomInput(e.target.value)}
                      placeholder="Введите room ID"
                      className="h-14"
                    />
                    <Button
                      onClick={handleGoToRoom}
                      size="lg"
                      variant="secondary"
                      className="h-14 px-5"
                    >
                      <LogIn className="w-5 h-5 mr-2" />
                      Войти
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Room Ready Card */}
          {!connected && isRoomSelected && (
            <Card className="max-w-xl w-full">
              <CardContent className="pt-6 flex flex-col gap-4">
                <div className="flex flex-col items-center justify-center p-8 bg-muted/30 rounded-xl border border-dashed text-center gap-3">
                  <div className="p-4 bg-primary/10 rounded-full text-primary mb-2">
                    <MonitorPlay className="w-10 h-10" />
                  </div>
                  <div className="space-y-2">
                    <h3 className="font-semibold text-xl">Комната готова к подключению</h3>
                    <div className="inline-flex items-center gap-2 rounded-lg border bg-background px-3 py-2">
                      <span className="font-mono text-sm">{activeRoomId}</span>
                      <Button variant="ghost" size="icon" onClick={handleCopyRoomId} className="h-7 w-7">
                        <Copy className="h-4 w-4" />
                      </Button>
                    </div>
                    <p className="text-muted-foreground mt-2 max-w-sm">
                      Подключение к SFU будет выполнено только в рамках этой комнаты.
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <Button onClick={handleJoin} size="lg" className="w-full text-lg h-14">
                    Войти в комнату
                  </Button>
                  <Button
                    onClick={() => navigate('/conference')}
                    size="lg"
                    variant="outline"
                    className="w-full text-base h-14"
                  >
                    Сменить комнату
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Active Conference Area */}
          {connected && (
            <div className="flex flex-col gap-4">
              
              {/* Main Video Grid */}
              <div className={`grid gap-4 ${peers.length === 0 ? 'grid-cols-1 md:max-w-4xl w-full' : 'grid-cols-1 md:grid-cols-2 lg:grid-cols-3'}`}>
                
                {/* Primary speaker / Local if alone */}
                <VideoTile 
                  stream={localStream} 
                  isLocal={true} 
                  displayName={user?.firstName || 'Я'} 
                  isPrimary={peers.length === 0} 
                />
                
                {/* Remote Peers */}
                {peers.map((peer, idx) => (
                  <VideoTile
                    key={peer.peerId}
                    stream={peer.stream}
                    displayName={peer.displayName}
                    isPrimary={idx === 0} // Simplify: make first remote peer primary if testing
                  />
                ))}
              </div>

              {/* Control Bar */}
              <div className="flex flex-col md:flex-row items-center justify-between gap-4 bg-card border rounded-2xl p-4 shadow-sm mt-4 md:max-w-4xl w-full">
                <div className="flex items-center gap-3">
                  <Badge variant="outline" className="gap-2 py-1.5 px-4 text-sm bg-green-500/10 text-green-600 border-green-500/20">
                    <div className="w-2 h-2 rounded-full bg-green-500 animate-pulse" />
                    Подключено
                  </Badge>
                  <div className="text-sm font-medium text-muted-foreground ml-2">
                    Участников: {participants.size + 1}
                  </div>
                  {activeRoomId && (
                    <div className="text-xs font-mono text-muted-foreground border rounded px-2 py-1">
                      room: {activeRoomId}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-3">
                  <Button 
                    variant={micEnabled ? 'secondary' : 'destructive'} 
                    size="icon" 
                    onClick={toggleMic}
                    className="rounded-full w-12 h-12"
                  >
                    {micEnabled ? <Mic className="w-5 h-5" /> : <MicOff className="w-5 h-5" />}
                  </Button>
                  
                  <Button 
                    variant={camEnabled ? 'secondary' : 'destructive'} 
                    size="icon" 
                    onClick={toggleCam}
                    className="rounded-full w-12 h-12"
                  >
                    {camEnabled ? <Video className="w-5 h-5" /> : <VideoOff className="w-5 h-5" />}
                  </Button>

                  <Button 
                    variant={showStats ? 'default' : 'outline'} 
                    size="icon" 
                    onClick={() => setShowStats(!showStats)}
                    className="rounded-full w-12 h-12 ml-2"
                  >
                    <Activity className="w-5 h-5" />
                  </Button>

                  <Button 
                    variant="destructive" 
                    onClick={handleLeave}
                    className="rounded-full px-6 h-12 ml-2"
                  >
                    <PhoneOff className="w-5 h-5 mr-2" />
                    Завершить
                  </Button>
                </div>
              </div>

              {/* Quality Metrics Panel */}
              {showStats && metrics && (
                <Card className="mt-2 bg-black/5 border-0 md:max-w-4xl">
                  <CardContent className="p-4 md:p-6">
                    <div className="flex items-center gap-2 mb-4 text-sm font-medium">
                      <Settings className="w-4 h-4 text-muted-foreground" />
                      WebRTC SFU Connection Stats (Автоматическое управление BWE)
                    </div>
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
                      <div className="bg-background rounded-xl p-4 border shadow-sm">
                        <div className="text-muted-foreground mb-1 text-xs uppercase font-medium">Целевое Видео</div>
                        <div className="font-mono font-medium text-emerald-600 text-lg">12.0 Mbps</div>
                      </div>
                      <div className="bg-background rounded-xl p-4 border shadow-sm">
                        <div className="text-muted-foreground mb-1 text-xs uppercase font-medium">Текущий Tx</div>
                        <div className="font-mono font-medium text-lg">{(metrics.currentVideoBitrateBps / 1_000_000).toFixed(2)} Mbps</div>
                      </div>
                      <div className="bg-background rounded-xl p-4 border shadow-sm">
                        <div className="text-muted-foreground mb-1 text-xs uppercase font-medium">Видео кодек</div>
                        <div className="font-mono font-medium text-primary text-lg">{metrics.codec || 'VP8/H264'}</div>
                      </div>
                      <div className="bg-background rounded-xl p-4 border shadow-sm">
                        <div className="text-muted-foreground mb-1 text-xs uppercase font-medium">Аудио</div>
                        <div className="font-mono font-medium text-lg">Opus {(metrics.currentAudioBitrateBps / 1000).toFixed(0)}kbps</div>
                      </div>
                      <div className="bg-background rounded-xl p-4 border shadow-sm">
                        <div className="text-muted-foreground mb-1 text-xs uppercase font-medium">Разрешение</div>
                        <div className="font-mono font-medium text-lg">{metrics.width}x{metrics.height}</div>
                      </div>
                      <div className="bg-background rounded-xl p-4 border shadow-sm">
                        <div className="text-muted-foreground mb-1 text-xs uppercase font-medium">FPS</div>
                        <div className="font-mono font-medium text-lg">{metrics.fps}</div>
                      </div>
                      <div className="bg-background rounded-xl p-4 border shadow-sm">
                        <div className="text-muted-foreground mb-1 text-xs uppercase font-medium">RTT / Jitter</div>
                        <div className="font-mono font-medium text-lg">{metrics.rttMs}ms / {metrics.jitterMs}ms</div>
                      </div>
                      <div className="bg-background rounded-xl p-4 border shadow-sm">
                        <div className="text-muted-foreground mb-1 text-xs uppercase font-medium">Потеря пакетов</div>
                        <div className="font-mono font-medium text-rose-500 text-lg">{(metrics.packetLossRate * 100).toFixed(1)}%</div>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              )}

            </div>
          )}
        </div>
      </main>
    </div>
  );
};

export default ConferencePage;
