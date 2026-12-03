# Instagram Plugin — Known Limitations

1. **Private Profiles**: Media from private profiles can only be downloaded if the currently logged-in browser session is an approved follower.
2. **Expired Stories**: Stories older than 24 hours cannot be retrieved unless they have been pinned to a profile Highlight.
3. **GraphQL Rate Limits**: Rapid pagination across thousands of posts may trigger temporary Meta HTTP 429 throttling.
4. **Profile lookup fallback**: REST `web_profile_info` is deprecated on web and
   answers HTTP 404 even for authenticated sessions (observed 2026-11-29), so it
   is only a last-resort probe. Numeric user IDs are normally resolved from inline
   `<script>` inspection (`profile_id`, `page_id`, `props.id`) or from the first
   GraphQL feed page (which also covers zero-post profiles). Only profiles with
   neither local IDs nor feed posts can fail ID discovery.
