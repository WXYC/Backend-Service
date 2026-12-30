-- BS#3989: lists for correcting a mistyped song title in catalog search.
--
-- Adds four tables. jobs/library-track-index fills them while
-- LIBRARY_TRACK_INDEX_TYPO_LISTS_ENABLED is on; nothing reads them yet.
--
--   - library_song_title_record: one row per record and distinct folded title.
--   - library_song_title: one row per distinct folded title, with the number of
--     records holding it; a GIN trigram index serves `title % <typed>`.
--   - library_song_word: one row per distinct word of library_track_index, read
--     by primary key only.
--   - library_search_text: one row per library record, names and songs in one
--     tsvector, with a GIN index.
--
-- The tables are new and empty, so their indexes are plain CREATE INDEX, and
-- the migration fills nothing. pg_trgm is already installed.
--
-- @no-precondition-needed: all four tables are new and empty, so the primary
-- keys and foreign keys have no existing rows to violate.

CREATE TABLE "wxyc_schema"."library_search_text" (
	"library_id" integer PRIMARY KEY NOT NULL,
	"search_doc" "tsvector" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wxyc_schema"."library_song_title" (
	"title" text PRIMARY KEY NOT NULL,
	"records" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wxyc_schema"."library_song_title_record" (
	"library_id" integer NOT NULL,
	"title" text NOT NULL,
	CONSTRAINT "library_song_title_record_library_id_title_pk" PRIMARY KEY("library_id","title")
);
--> statement-breakpoint
CREATE TABLE "wxyc_schema"."library_song_word" (
	"word" text PRIMARY KEY NOT NULL,
	"records" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "wxyc_schema"."library_search_text" ADD CONSTRAINT "library_search_text_library_id_library_id_fk" FOREIGN KEY ("library_id") REFERENCES "wxyc_schema"."library"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wxyc_schema"."library_song_title_record" ADD CONSTRAINT "library_song_title_record_library_id_library_id_fk" FOREIGN KEY ("library_id") REFERENCES "wxyc_schema"."library"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "library_search_text_search_doc_idx" ON "wxyc_schema"."library_search_text" USING gin ("search_doc");--> statement-breakpoint
CREATE INDEX "library_song_title_title_trgm_idx" ON "wxyc_schema"."library_song_title" USING gin ("title" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "library_song_title_record_title_idx" ON "wxyc_schema"."library_song_title_record" USING btree ("title");