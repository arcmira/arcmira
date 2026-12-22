import { ArcmiraClient, type Arcmira } from '../src/index.js';
const client = new ArcmiraClient({ apiKey: 'compile-only' });
async function consumer() {
    for await (const job of await client.transcripts.listRequests()) {
        const row: Arcmira.TranscriptJob = job;
        void row;
    }
    const result = await client.transcripts.get({ video_id: 'dQw4w9WgXcQ', quality: 'arcmira', max_chars: 5000, fields: 'compact' });
    const youtubeResult = await client.transcripts.get({ video_id: 'dQw4w9WgXcQ', quality: 'youtube' });
    const defaultResult = await client.transcripts.get({ video_id: 'dQw4w9WgXcQ' });
    void youtubeResult;
    void defaultResult;
    if (result.state === 'ready') {
        const quality: 'arcmira' | 'youtube' = result.quality;
        const source: 'arcmira' | 'creator_captions' | 'third_party_quick' = result.source;
        const baseLanguage: string = result.base_language;
        const translationLanguages: string[] = result.translation_languages;
        void quality;
        void source;
        void baseLanguage;
        void translationLanguages;
        result.lines?.map(line => line.text);
        const speaker: string | null | undefined = result.speakers?.[0]?.entity_id;
        void speaker;
        // @ts-expect-error the ready variant carries no job
        result.job;
    } else if (result.state === 'pending') {
        const job: Arcmira.TranscriptJob = result.job;
        job.status_url.toUpperCase();
        // @ts-expect-error pending has no transcript lines
        result.lines;
    } else {
        const state: 'failed' = result.state;
        void result.last_attempt;
        void state;
    }
    for await (const mention of await client.mentions.list({ entity_id: 'ent_14', after: '2026-09-01', before: '2026-10-01' })) void mention.start_seconds;
    for await (const row of await client.recommendations.list({ entity_id: 'ent_14', class: 'mention' })) {
        const kind: 'sponsored' | 'organic' | 'mention' = row.class;
        void kind;
    }
    await client.monitors.create({ name: 'Weekly digest', notify_frequency: 'weekly' });
    await client.monitors.rules.add({ id: 'mon_1', rule: { v: 1, subject: { types: ['organization'] }, rows: [] } });
    await client.monitors.entities.add({ id: 'mon_1', names: [{ name: 'Ramp', type: 'organization' }] });
    await client.alerts.list({ limit: 10 });
    await client.lists.list();
    await client.lists.templates.list();
    await client.ingest.quote({ videos: ['dQw4w9WgXcQ'], quality: 'arcmira' });
    await client.ingest.quote({ videos: ['dQw4w9WgXcQ'], quality: 'youtube' });
    await client.me.updateSettings({ transcripts: { quality: 'arcmira' } });
    const coverage = await client.channels.coverage({ channel_id: 'UC-DRzaGnL_vtBUpCFH5M0tg' });
    const arcmiraMix: number = coverage.channel.source_mix.arcmira;
    void arcmiraMix;
    const hits = await client.transcripts.search({ q: 'GPU demand', limit: 20, source: 'arcmira', fields: 'compact' });
    const retryableCheck = (err: Arcmira.Error_): boolean | undefined => err.error.retryable;
    void retryableCheck;
    for (const hit of hits.chunks) {
        const match: 'phrase' | 'all_words' | 'partial' = hit.match;
        const matchedLine: number | null = hit.line_start_seconds;
        void match;
        void matchedLine;
    }
    const me = await client.me.get();
    const kind: 'personal' | 'team' = me.account.kind;
    const role: 'owner' | 'admin' | 'member' = me.role;
    void kind;
    void role;
    // @ts-expect-error trackers are created in a monitor; POST /v1/trackers is retired
    await client.trackers.create({ entity_name: 'Ramp', entity_type: 'organization' });
    // @ts-expect-error top-up credits are gone
    void me.usage.credits?.purchased;
    await client.monitors.update({ id: 'mon_1', paused: true });
    // @ts-expect-error reads take entity_id; names are not a filter
    await client.mentions.list({ entity_name: 'Ramp' });
    // @ts-expect-error the date pair is after and before
    await client.mentions.list({ entity_id: 'ent_14', date_from: '2026-09-01' });
    // @ts-expect-error canonical quality is arcmira | youtube
    await client.transcripts.get({ video_id: 'dQw4w9WgXcQ', quality: 'premium' });
    // @ts-expect-error canonical source is arcmira | creator_captions | third_party_quick
    await client.transcripts.search({ q: 'GPU demand', source: 'arcmira_premium' });
    // @ts-expect-error an Arcmira read is one GET; transcripts.request is not SDK surface
    await client.transcripts.request({ video_id: 'dQw4w9WgXcQ' });
    // @ts-expect-error monitor bodies are snake_case
    await client.monitors.create({ name: 'Ramp', notifyFrequency: 'daily' });
}
void consumer;
