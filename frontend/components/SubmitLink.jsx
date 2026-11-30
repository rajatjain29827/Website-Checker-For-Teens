import { useState } from "react";
import api from "../src/api";

const POLL_INTERVAL_MS = 2000;
const MAX_ATTEMPTS = 90; // 3 minutes

function waitForJob(jobId) {
    return new Promise((resolve, reject) => {
        let attempts = 0

        const timer = setInterval(async () => {
            attempts += 1

            try {
                const { data } = await api.get(`/api/jobs/${jobId}`)

                if (data.status === 'done') {
                    clearInterval(timer)
                    resolve(data.result)
                } else if (data.status === 'error') {
                    clearInterval(timer)
                    reject(new Error(data.error || 'Analysis failed'))
                }
            } catch (err) {
                if (err.response?.status === 404) {
                    clearInterval(timer)
                    reject(new Error('This job expired. Please submit the link again.'))
                }
            }

            if (attempts > MAX_ATTEMPTS) {
                clearInterval(timer)
                reject(new Error('Timed out waiting for the analysis.'))
            }
        }, POLL_INTERVAL_MS)
    })
}

function SubmitLink() {
    const [loading, setLoading] = useState(false)
    const [link1, setLink] = useState('')
    const [reply, setReply] = useState('')
    const [flags, setFlags] = useState([])
    const [status, setStatus] = useState('')

    async function handleSubmit(e) {
        e.preventDefault()

        const link = link1.trim()
        if (!link) return

        setLoading(true)
        setReply('')
        setFlags([])
        setStatus('Scraping the page and analysing the chat… this can take up to a minute.')

        try {
            const { data } = await api.post('/api', { link })
            const result = await waitForJob(data.jobId)

            setFlags(result.flags || [])

            if (result.safe === false) {
                setReply(`!DANGER!! ${result.reason || 'Harmful content detected'}`)
            } else {
                setReply('Chats are safe.')
            }
        } catch (err) {
            setReply(err.message || 'An error occurred while analysing the link.')
        } finally {
            setStatus('')
            setLoading(false)
        }
    }

    return (
        <main className="flex w-full flex-1 flex-col items-center justify-center gap-4 px-4 py-6">
            <form onSubmit={handleSubmit} className="flex w-full max-w-2xl flex-col items-center gap-4">
                <label htmlFor="lnk" className="text-center text-xl text-blue-300 md:text-2xl">
                    Paste URL link here :
                </label>
                <input
                    id="lnk"
                    name="link"
                    type="url"
                    inputMode="url"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder="https://…"
                    value={link1}
                    onChange={(e) => setLink(e.target.value)}
                    required
                    className="w-full max-w-xl rounded-2xl border-2 border-blue-950 bg-blue-950 p-3 text-base text-white placeholder:text-blue-300/50 focus:border-blue-500 focus:outline-none"
                />
                <button
                    type="submit"
                    disabled={loading}
                    className="h-12 w-full rounded-2xl bg-blue-950 text-lg text-gray-100 transition-colors hover:bg-gray-900 disabled:cursor-not-allowed disabled:opacity-60 sm:max-w-xs"
                >
                    {loading ? 'Analysing…' : 'Submit'}
                </button>
            </form>

            <section aria-live="polite" className="flex w-full max-w-3xl flex-col items-center gap-2">
                {status && (
                    <p className="max-w-full break-words text-center text-sm text-emerald-200 md:text-base">
                        {status}
                    </p>
                )}
                {flags.length > 0 && (
                    <ul className="flex flex-wrap justify-center gap-2">
                        {flags.map((flag) => (
                            <li key={flag} className="rounded-full bg-amber-300/15 px-3 py-1 text-sm text-amber-300 md:text-base">
                                Flagged: {flag}
                            </li>
                        ))}
                    </ul>
                )}
                {reply && (
                    <p className="max-w-full break-words border-b-4 border-blue-300 pb-4 text-center text-lg text-sky-400 md:text-2xl">
                        {reply}
                    </p>
                )}
            </section>
        </main>
    )
}

export default SubmitLink
