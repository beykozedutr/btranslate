import { useEffect, useState } from 'react';
import { RiFileCopyLine, RiRestartLine } from '@remixicon/react';
import { Button } from '@/components/base/buttons/button';
import { Input } from '@/components/base/input/input';
import { Select, SelectItem } from '@/components/base/select/select';
import { Switch } from '@/components/base/switch/switch';
import { apiJson, jsonBody, type Engine, type Settings, type SsoConfig } from '@/lib/api';
import { Chip } from '@/components/base/badges/chip';
import { broadcast, ENGINE_NAMES, problemText } from '@/lib/broadcast';
import { Card, CardHeader, Dialog, useToast } from '../ui';

const DEFAULTS: Settings = { voice_engine: 'deepl', flush_on_punctuation: true, max_words: 12, silence_ms: 500 };

export function SettingsView() {
  const toast = useToast();
  const [s, setS] = useState<Settings | null>(null);
  const [maxWords, setMaxWords] = useState('12');
  const [silence, setSilence] = useState('500');
  const [saving, setSaving] = useState(false);
  const [restartOpen, setRestartOpen] = useState(false);

  const apply = (cfg: Settings) => {
    setS(cfg);
    setMaxWords(String(cfg.max_words));
    setSilence(String(cfg.silence_ms));
    broadcast.setFlushConfig(cfg); // also applies to a broadcast running in this tab
  };

  useEffect(() => {
    apiJson<Settings>('/api/settings').then((cfg) => { apply(cfg); broadcast.setEngineConfig(cfg); }).catch(() => toast('Ayarlar yüklenemedi', 'error'));
  }, [toast]);

  // The engine is saved as soon as it is picked, without touching unsaved edits below.
  const chooseEngine = async (engine: Engine) => {
    if (!s || engine === s.voice_engine) return;
    const previous = s.voice_engine;
    setS({ ...s, voice_engine: engine });
    setSaving(true);
    try {
      const cfg = await apiJson<Settings>('/api/settings', jsonBody({ voice_engine: engine }, 'PUT'));
      setS((cur) => cur && { ...cur, voice_engine: cfg.voice_engine, engines: cfg.engines });
      broadcast.setEngineConfig(cfg);
      toast(`Çeviri motoru ${ENGINE_NAMES[cfg.voice_engine]} olarak kaydedildi`, 'success');
    } catch (err) {
      setS((cur) => cur && { ...cur, voice_engine: previous });
      toast(err instanceof Error ? err.message : 'Kaydedilemedi', 'error');
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    if (!s) return;
    setSaving(true);
    try {
      const body = { ...s, max_words: parseInt(maxWords, 10) || 0, silence_ms: parseInt(silence, 10) || 500 };
      const cfg = await apiJson<Settings>('/api/settings', jsonBody(body, 'PUT'));
      apply(cfg);
      broadcast.setEngineConfig(cfg);
      toast('Ayarlar kaydedildi', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Kaydedilemedi', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (!s) return <Card><p className="text-body-regular text-text-tertiary">Yükleniyor…</p></Card>;

  return (
    <div className="flex max-w-3xl flex-col gap-4">
      <Card>
        <CardHeader title="Çeviri Motoru" description="Sesli konuşmanın nasıl işleneceğini seçin. Seçim hemen kaydedilir ve sonraki yayın başlatıldığında geçerli olur." />
        <div className="flex flex-col gap-1.5">
          <span className="text-body-medium text-text-primary">Motor</span>
          <Select aria-label="Motor" selectedKey={s.voice_engine} className="max-w-md" isDisabled={saving}
            onSelectionChange={(k) => void chooseEngine(k === 'openai' ? 'openai' : 'deepl')}>
            <SelectItem id="deepl">DeepL (tarayıcı tanıma + metin çeviri) — varsayılan</SelectItem>
            <SelectItem id="openai">OpenAI realtime (sunucu ses çevirisi)</SelectItem>
          </Select>
          {s.engines && !s.engines[s.voice_engine].ready && (
            <p role="alert" className="text-body-2-regular text-text-error-primary">{problemText(s.voice_engine, 'no_key')}</p>
          )}
        </div>
        <ul className="mt-4 flex list-disc flex-col gap-1.5 ps-5 text-body-2-regular text-text-secondary">
          <li><b className="text-text-primary">DeepL:</b> Konuşma tanıma host tarayıcısında (Chrome/Edge). Katılımcı sesi cihazın kendi TTS’i ile.</li>
          <li><b className="text-text-primary">OpenAI:</b> Ses sunucuda çevrilir; çevrilmiş gerçek ses katılımcıya akıtılır (mobilde de çalışır). Kaynak dili otomatik algılar. Yalnızca Türkçe → İngilizce için uygundur; Türkçe çıktı resmî olarak desteklenmez. OPENAI_API_KEY gerekir; dakika başı ücretlidir.</li>
        </ul>
      </Card>

      <Card>
        <CardHeader
          title="Çeviri Segmentleme"
          description="Konuşmanın ne zaman bir cümle olarak kapatılıp çeviriye gönderileceğini belirler (yalnızca DeepL motoru). Daha erken kapatma = daha hızlı ama daha kısa parçalar."
        />
        <div className="flex flex-col gap-5">
          <Switch isSelected={s.flush_on_punctuation} onChange={(v) => setS({ ...s, flush_on_punctuation: v })}>
            Cümle sonu noktalamasında kapat ( . ! ? … )
          </Switch>
          <div className="grid gap-4 sm:grid-cols-2">
            <Input label="Maksimum kelime" type="number" inputMode="numeric" value={maxWords} onChange={setMaxWords} hint="0 = kapalı (0–60)" />
            <Input label="Sessizlik eşiği (ms)" type="number" inputMode="numeric" value={silence} onChange={setSilence} hint="Duraklamada kapat (200–5000)" />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void save()} disabled={saving}>Kaydet</Button>
            <Button variant="secondary" onClick={() => apply({ ...DEFAULTS, voice_engine: s.voice_engine, engines: s.engines })}>Varsayılana dön</Button>
          </div>
          <p className="text-caption-1-regular text-text-tertiary">Bu ayarlar sunucuda saklanır ve tüm yayın ekranlarına uygulanır.</p>
        </div>
      </Card>

      <GoogleSsoCard />

      <Card>
        <CardHeader title="Sunucu" description="Uygulamayı yeniden başlatır (systemd/PM2 birkaç saniye içinde tekrar ayağa kaldırır). Aktif yayın ve bağlantılar kısa süre kesilir." />
        <Button variant="danger" leadingIcon={RiRestartLine} onClick={() => setRestartOpen(true)}>Servisi Yeniden Başlat</Button>
      </Card>

      <Dialog
        isOpen={restartOpen} onClose={() => setRestartOpen(false)} danger submitLabel="Yeniden Başlat"
        title="Servis yeniden başlatılsın mı?" description="Aktif yayın birkaç saniye kesilir; katılımcılar otomatik olarak yeniden bağlanır."
        onSubmit={async () => {
          await apiJson('/api/system/restart', { method: 'POST' });
          toast('Yeniden başlatılıyor… ~5 sn', 'success');
        }}
      />
    </div>
  );
}

/** Google Workspace SAML: status and the values to enter in the Google Admin console. */
function GoogleSsoCard() {
  const toast = useToast();
  const [cfg, setCfg] = useState<SsoConfig | null>(null);
  useEffect(() => { apiJson<SsoConfig>('/api/auth/saml/config').then(setCfg).catch(() => setCfg(null)); }, []);
  if (!cfg) return null;
  const copy = (v: string) => navigator.clipboard?.writeText(v).then(() => toast('Kopyalandı', 'success'), () => {});
  const rows: [string, string][] = [
    ['ACS URL', cfg.acs_url],
    ['Entity ID', cfg.entity_id],
    ['Name ID biçimi', 'EMAIL'],
    ['Name ID', 'Basic Information > Primary email'],
  ];
  return (
    <Card>
      <CardHeader
        title="Google ile giriş (SAML)"
        description={`Kullanıcılar ekranında eklenen @${cfg.email_domain} adresleri Google Workspace hesaplarıyla giriş yapar. Panelde tanımlı olmayan adresler reddedilir.`}
        actions={<Chip variant="subtle" color={cfg.enabled ? 'lime' : 'neutral'}>{cfg.enabled ? 'Etkin' : 'Kapalı'}</Chip>}
      />
      <p className="mb-3 text-body-2-regular text-text-secondary">
        Google Yönetici Konsolu → Uygulamalar → Web ve mobil uygulamalar → Özel SAML uygulaması ekle. Hizmet sağlayıcı ayrıntılarına şunları girin:
      </p>
      <dl className="grid gap-2">
        {rows.map(([k, v]) => (
          <div key={k} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-border-button-default px-3 py-2">
            <dt className="w-32 shrink-0 text-body-2-medium text-text-secondary">{k}</dt>
            <dd className="min-w-0 flex-1 font-mono text-body-2-regular break-all text-text-primary">{v || '—'}</dd>
            {v && k !== 'Name ID' && <Button size="xs" variant="ghost" leadingIcon={RiFileCopyLine} onClick={() => copy(v)}>Kopyala</Button>}
          </div>
        ))}
      </dl>
      {cfg.metadata_url && (
        <p className="mt-3 text-body-2-regular text-text-secondary">
          SP meta verisi: <a className="text-accent-700 underline" href={cfg.metadata_url} target="_blank" rel="noopener">{cfg.metadata_url}</a>
        </p>
      )}
      {cfg.cert_error && (
        <p className="mt-3 rounded-xl bg-background-secondary-default px-3 py-2 text-body-2-regular text-text-error-primary">
          Sertifika okunamadı: <span className="font-mono break-all">{cfg.cert_error}</span>
        </p>
      )}
      {cfg.missing.length > 0 && !cfg.cert_error && (
        <p className="mt-3 rounded-xl bg-background-secondary-default px-3 py-2 text-body-2-regular text-text-secondary">
          Etkinleştirmek için sunucu <code className="font-mono">.env</code> dosyasına ekleyin: <b className="font-mono text-text-primary">{cfg.missing.join(', ')}</b> — Google’ın verdiği SSO URL, Entity ID ve sertifika (README’de adım adım).
        </p>
      )}
    </Card>
  );
}
