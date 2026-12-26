# Per-story names and terms

Vision translates one image at a time, so a name can be written differently in
the next chapter. A glossary fixes the Thai form of names and terms for a story.
This is the glossary part of roadmap milestone 3.

## Use

Open a chapter, open **ชื่อและคำเฉพาะของเรื่องนี้** in the panel, write one term per
line as `Kaito = ไคโตะ`, and save. The terms are used from the next translation on.
Pressing **แปลภาพที่เห็น** translates visible images again when the terms changed,
which uses quota; corrections saved with the old terms are not carried over.
They return if the old terms do.

## Which pages belong to a story

The editor shows the story it saves to, for example `reader.example/one-piece`.
It is the page address without the part that names a chapter (`chapter-12`,
`ep-5`, or a number at the end). This is a guess from common address shapes:

- When an address names no story (`/chapter/123`, `/viewer/123`), each chapter has
  its own glossary, so terms do not carry over on that site.
- A story named only in the query is recognised for common names such as
  `?manga=` or `?title_no=`; otherwise the page has its own glossary.
- A site that puts something unusual after the story name (`/read/one-piece-1095`)
  also splits a story by chapter.

There is no way to choose the story by hand yet.

## Behavior and limits

- At most 50 terms per story, 60 characters on each side, and 100 stories. They are
  kept in this Chrome profile without expiry. **ลบคำแปลที่บันทึกไว้** does not delete
  them; to delete, empty the box and save.
- Terms go to the provider together with the image. They are quoted as reference
  data in the request, never placed in the instructions, and both the worker and
  the gateway check their number, length and characters.
- Saved results are reused only with the same terms, in any order. A result saved
  without terms keeps its key.
- The extension refuses to translate with terms when the gateway is too old to
  apply them. It asks before spending quota.

## Not verified

Automated tests use generated dialogue and no provider. Whether a model follows
the terms, and whether translations get better, needs a human comparison on
authorized images.
