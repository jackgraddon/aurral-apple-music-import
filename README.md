# Apple Music Import

An [Aurral](https://docs.aurral.org) plugin that imports your Apple Music library: liked songs, saved songs and albums, and the playlists you created or saved. Playlists become Aurral playlists with their Apple Music covers, and Aurral downloads whatever you don't already have.

## Install
In Aurral, go to **Settings > Plugins**, paste `https://github.com/jackgraddon/aurral-apple-music-import`, and install. The plugin stays off until you turn it on. It needs **Aurral's API** access to create playlists and request downloads.

## Good to know
- Apple offers no public sign-in for third-party apps, so the plugin uses the same tokens as the Apple Music web player. This is unofficial and may break if Apple changes music.apple.com.
- Aurral's plugin API is in beta, so an Aurral update can require a plugin update.
- A playlist imports at most 5,000 tracks, an Aurral limit. Saved songs and albums have no limit because they are requested straight into the library.

## Connect
1. Sign in at https://music.apple.com.
2. Open dev tools (F12 / Cmd+Opt+I) > **Network**, reload the page.
3. Filter for `amp-api` and click any request.
4. Pick a request whose **Method is GET** (not OPTIONS: those have no token).
5. Right-click it > **Copy > Copy as cURL** (or copy the request headers).
6. Paste it into the plugin's **Apple Music login** field. The plugin extracts the `media-user-token` (and the web player's own token) itself. Pasting only the media-user-token value also works.

The token lasts about 6 months. When Apple refuses it, repeat the steps above.

## Choose what to import
Tick the boxes on the plugin's page: Full library, or any of Liked songs, Saved songs, Saved albums, Playlists you created, Playlists you saved. Liked songs and playlists become Aurral playlists. Saved songs and albums go straight into the library (no 5,000-song limit) when "Have Aurral download what's missing" is on: whole albums when you saved most of an album, single songs otherwise, matched by MusicBrainz IDs. Each run does up to 500 requests (adjustable) and the rest follow on later runs. Aurral creates the playlists on its next hourly run, and new playlists you add later are picked up the same way. To import only some playlists, type words from their names in "Only playlists containing".

`import-links.txt` in the plugin's data folder lists every collection with its link, for one-off imports through Aurral > Import playlist.

## Import everything
Tick the boxes you want, turn the plugin on, then open the menu of any Aurral playlist and choose **Sync Apple Music library**. It also runs by itself every hour; the download-queue limit keeps it from flooding Aurral. Each collection is imported once; new playlists are picked up on later runs.

## Liked songs
Liked songs import as a playlist named "Apple Music - Liked Songs". Aurral doesn't let plugins mark favorites, so open the "Apple Music - Liked Songs" playlist and like the songs there yourself.

## Import one playlist from Aurral's Import screen
Choose **Apple Music**, then paste one of these links and press Load:

- A playlist in your library: open it at https://music.apple.com, sign in, and copy the address bar (it looks like `https://music.apple.com/us/library/playlist/p.XXXX`).
- A public Apple Music playlist link (`pl.` in the address).
- Liked songs: `https://music.apple.com/library/favorites`
- All saved songs: `https://music.apple.com/library/songs`
- All saved albums: `https://music.apple.com/library/albums`

## Protecting the downloader
Two limits keep a big import from swamping Aurral. **Pause while this many downloads are waiting** (default 1000) holds back new requests and playlist imports until the queue shrinks, and **Stop below this much free disk space** (default 20 GB) stops requesting when the disk is nearly full. Paused work resumes on the next run.

Albums that can't be matched safely are requested song by song. They are listed in `needs-attention.txt` in the plugin's data folder.

## Playlist covers
Imported playlists get their Apple Music cover, including custom covers you made. The plugin only replaces a cover it set itself, so a cover you change in Aurral stays. Tick **Keep Aurral's own playlist covers** to turn this off.

## Name clashes
If Aurral already has a playlist with the same name, from ListenBrainz, Spotify or made by hand, the plugin skips that playlist and says so in the log. Import it by link if you want both.
