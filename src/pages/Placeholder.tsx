import { PageHeader } from '../components/PageChrome'

/** Pages that later steps build. */
export function Placeholder({ title }: { title: string }) {
  return (
    <>
      <PageHeader title={title} />
      <div className="p-4">
        <div className="panel text-muted p-4">{title} isn’t built yet.</div>
      </div>
    </>
  )
}
