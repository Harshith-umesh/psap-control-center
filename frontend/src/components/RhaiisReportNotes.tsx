import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { rhaiisReportsApi, type RhaiisReportNote, type RhaiisReportNoteBody } from '../services/api'
import { reportNotePath, reportReference } from '../utils/rhaiisReportLinks'

const emptyDraft: RhaiisReportNoteBody = { body: '', section: '' }
const buttonClass = 'rounded border border-gray-300 px-2 py-1 text-xs font-medium hover:bg-gray-50 disabled:opacity-50'
const fieldClass = 'mt-1 w-full rounded-md border border-gray-300 p-2 text-sm'

function NoteBody({ body }: { body: string }) {
  return (
    <p className="whitespace-pre-wrap break-words text-sm text-gray-800">
      {body.split(/(\S+)/).map((piece, index) => {
        const candidate = piece.replace(/[.,;!?)]+$/, '')
        const reference = reportReference(candidate, window.location.origin)
        if (!reference) return piece
        return (
          <span key={index}>
            <Link to={reference.path} className="text-indigo-700 underline">
              {reference.note ? 'Linked note' : 'Linked report'}
            </Link>
            {piece.slice(candidate.length)}
          </span>
        )
      })}
    </p>
  )
}

export default function RhaiisReportNotes({ reportId, viewer, focus }: {
  reportId: string
  viewer: string | null
  focus?: string
}) {
  const client = useQueryClient()
  const [page, setPage] = useState(1)
  const [draft, setDraft] = useState(emptyDraft)
  const [editing, setEditing] = useState<string>()
  const [copyFeedback, setCopyFeedback] = useState('')
  const [manualLink, setManualLink] = useState('')
  const focusedElement = useRef<HTMLElement>(null)
  const queryKey = ['rhaiis-report-notes', viewer, reportId] as const
  const query = useQuery({
    queryKey: [...queryKey, page, focus],
    queryFn: ({ signal }) => rhaiisReportsApi.notes(reportId, page, focus, signal),
    retry: false,
  })
  const focused = query.data?.focused_note
  const notes = query.data?.notes ?? []
  const visibleNotes = focused && !notes.some(note => note.id === focused.id) ? [focused, ...notes] : notes

  useEffect(() => {
    if (focus && focused?.id === focus) focusedElement.current?.scrollIntoView?.({ block: 'nearest' })
  }, [focus, focused?.id])

  const save = useMutation({
    mutationFn: ({ noteId, body }: { noteId?: string; body: RhaiisReportNoteBody }) =>
      noteId ? rhaiisReportsApi.editNote(reportId, noteId, body) : rhaiisReportsApi.addNote(reportId, body),
    onSuccess: (_data, { noteId }) => {
      setDraft(emptyDraft)
      setEditing(undefined)
      if (!noteId) setPage(1)
      void client.invalidateQueries({ queryKey })
    },
  })
  const remove = useMutation({
    mutationFn: (noteId: string) => rhaiisReportsApi.deleteNote(reportId, noteId),
    onSuccess: (_data, noteId) => {
      if (editing === noteId) {
        setDraft(emptyDraft)
        setEditing(undefined)
      }
      void client.invalidateQueries({ queryKey })
    },
  })
  const busy = save.isPending || remove.isPending

  function edit(note: RhaiisReportNote) {
    save.reset()
    remove.reset()
    setEditing(note.id)
    setDraft({ body: note.body, section: note.section })
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const body = draft.body.trim()
    if (!body || busy) return
    remove.reset()
    save.mutate({ noteId: editing, body: { body, section: draft.section.trim() } })
  }

  async function copyLink(noteId: string) {
    const link = new URL(reportNotePath(reportId, noteId), window.location.origin).href
    setManualLink('')
    try {
      await navigator.clipboard.writeText(link)
      setCopyFeedback('Note link copied.')
    } catch {
      setCopyFeedback('')
      setManualLink(link)
    }
  }

  return (
    <aside aria-label="Team notes" className="flex min-w-0 flex-col gap-4 rounded-xl border border-gray-200 bg-white p-4 xl:h-[75vh] xl:min-h-[30rem]">
      <h3 className="text-base font-semibold text-gray-900">Team notes</h3>
      <div className="min-h-24 space-y-3 overflow-y-auto" aria-busy={query.isFetching}>
        {query.isPending && <p role="status" className="text-sm text-gray-500">Loading notes…</p>}
        {query.isError && (
          <div>
            <p role="alert" className="mb-2 text-sm text-red-700">Could not load notes.</p>
            <button type="button" className={buttonClass} onClick={() => void query.refetch()}>Retry</button>
          </div>
        )}
        {focus && query.isSuccess && !focused && <p role="status" className="text-sm text-gray-600">This note is unavailable.</p>}
        {query.isSuccess && !visibleNotes.length && <p className="text-sm text-gray-500">No notes yet.</p>}
        {visibleNotes.map(note => {
          const selected = note.id === focus
          return (
            <article
              key={note.id}
              ref={selected ? focusedElement : undefined}
              aria-label={`${selected ? 'Linked note' : 'Note'} by ${note.author}`}
              className={`space-y-2 rounded-md border p-3 ${selected ? 'border-indigo-500 bg-indigo-50' : 'border-gray-200'}`}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                <span className="break-all text-sm font-semibold text-gray-900">{note.author}</span>
                <span className="text-xs text-gray-500">
                  <time dateTime={note.created_at}>{new Date(note.created_at).toLocaleString()}</time>
                  {note.updated_at && ' · Edited'}
                </span>
              </div>
              {note.section && <p className="break-words text-xs font-medium text-gray-600">{note.section}</p>}
              <NoteBody body={note.body} />
              <div className="flex flex-wrap gap-2">
                <button type="button" className={buttonClass} onClick={() => void copyLink(note.id)}>Copy link</button>
                {note.can_edit && <button type="button" disabled={busy} className={buttonClass} onClick={() => edit(note)}>Edit</button>}
                {note.can_delete && (
                  <button type="button" disabled={busy} className={buttonClass} onClick={() => {
                    if (window.confirm('Delete this note from the report?')) {
                      save.reset()
                      remove.mutate(note.id)
                    }
                  }}>Delete</button>
                )}
              </div>
            </article>
          )
        })}
        {(page > 1 || query.data?.has_more) && (
          <div className="flex gap-2">
            <button type="button" disabled={page === 1 || query.isFetching} className={buttonClass} onClick={() => setPage(page - 1)}>Newer notes</button>
            <button type="button" disabled={!query.data?.has_more || query.isFetching} className={buttonClass} onClick={() => setPage(page + 1)}>Older notes</button>
          </div>
        )}
      </div>

      <div className="mt-auto space-y-3 border-t border-gray-200 pt-3">
        {copyFeedback && <p role="status" className="text-xs text-gray-600">{copyFeedback}</p>}
        {manualLink && (
          <label className="block text-xs font-medium text-gray-700">
            Copy this note link
            <input readOnly value={manualLink} className={fieldClass} onFocus={event => event.currentTarget.select()} />
          </label>
        )}
        <form className="space-y-2" onSubmit={submit}>
          <label className="block text-sm font-medium text-gray-700">
            Section or chart (optional)
            <input maxLength={160} value={draft.section} disabled={busy}
              onChange={event => setDraft({ ...draft, section: event.target.value })} className={fieldClass} />
          </label>
          <label className="block text-sm font-medium text-gray-700">
            {editing ? 'Edit note' : 'Add a note'}
            <textarea required maxLength={2000} rows={3} value={draft.body} disabled={busy}
              onChange={event => setDraft({ ...draft, body: event.target.value })} className={fieldClass}
              placeholder="Share a takeaway or paste a report link…" />
          </label>
          {(save.isError || remove.isError) && (
            <p role="alert" className="text-sm text-red-700">
              {save.isError ? 'Could not save the note. Your draft is still here.' : 'Could not delete the note.'}
            </p>
          )}
          <div className="flex gap-2">
            <button type="submit" disabled={!draft.body.trim() || busy}
              className="rounded bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50">
              {editing ? 'Save note' : 'Post note'}
            </button>
            {editing && <button type="button" className={buttonClass} disabled={busy} onClick={() => {
              save.reset()
              setEditing(undefined)
              setDraft(emptyDraft)
            }}>Cancel</button>}
          </div>
        </form>
      </div>
    </aside>
  )
}
