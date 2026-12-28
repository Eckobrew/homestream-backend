// Generated from contract/openapi.json. Do not edit.
package uk.eckonet.homestream.api

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody

data class ApiResponse<T>(val status: Int, val body: T?, val bytes: ByteArray)
/** Blocking calls: invoke off the Android main thread. Tokens are never logged. */
class HomeStreamClient(private val baseUrl: String, private val bearerToken: String? = null, private val http: OkHttpClient = OkHttpClient()) {
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false }
    /** Caller owns the returned response and must close it; media bodies are streamed. */
    private fun executeStream(url: String, method: String, body: String?, range: String?): okhttp3.Response {
        val request = Request.Builder().url(url).method(method, body?.toRequestBody("application/json".toMediaType()))
        bearerToken?.let { request.header("Authorization", "Bearer $it") }
        range?.let { request.header("Range", it) }
        return http.newCall(request.build()).execute()
    }
    private inline fun <reified T> execute(url: String, method: String, body: String?, range: String?): ApiResponse<T> {
        val request = Request.Builder().url(url).method(method, body?.toRequestBody("application/json".toMediaType()))
        bearerToken?.let { request.header("Authorization", "Bearer $it") }
        range?.let { request.header("Range", it) }
        return http.newCall(request.build()).execute().use { response ->
            val bytes = response.body.bytes()
            val decoded: T? = if (!response.isSuccessful || bytes.isEmpty()) null else if (response.header("Content-Type")?.contains("application/json") == true) json.decodeFromString<T>(bytes.decodeToString()) else null
            ApiResponse(response.code, decoded, bytes)
        }
    }
    fun `web_get_auth`(query: WebGetAuthQuery): ApiResponse<WebGetAuthResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("auth")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`action`?.let { url.addQueryParameter("action", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_auth`(query: WebPostAuthQuery, body: WebPostAuthBody): ApiResponse<WebPostAuthResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("auth")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_auto_requests`(query: WebGetAutoRequestsQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("auto-requests")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_auto_requests`(query: WebPostAutoRequestsQuery, body: WebPostAutoRequestsBody): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("auto-requests")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_recommender`(query: WebGetRecommenderQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("recommender")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`export`?.let { url.addQueryParameter("export", it.toString()) }
        query.`limit`?.let { url.addQueryParameter("limit", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_recommender`(query: WebPostRecommenderQuery, body: WebPostRecommenderBody): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("recommender")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_config`(query: WebGetConfigQuery): ApiResponse<PublicConfig> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("config")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_config`(query: WebPostConfigQuery, body: WebPostConfigBody): ApiResponse<WebPostConfigResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("config")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`action`?.let { url.addQueryParameter("action", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_home`(query: WebGetHomeQuery): ApiResponse<HomeResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("home")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`pageSize`?.let { url.addQueryParameter("pageSize", it.toString()) }
        query.`cursor`?.let { url.addQueryParameter("cursor", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_library_type_`(`type`: String, query: WebGetLibraryTypeQuery): ApiResponse<LibraryResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("library").addPathSegment(`type`)
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`search`?.let { url.addQueryParameter("search", it.toString()) }
        query.`letter`?.let { url.addQueryParameter("letter", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_categories_type_`(`type`: String, query: WebGetCategoriesTypeQuery): ApiResponse<WebGetCategoriesTypeResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("categories").addPathSegment(`type`)
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_media_id_`(`id`: String, query: WebGetMediaIdQuery): ApiResponse<MediaResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("media").addPathSegment(`id`)
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        query.`recap`?.let { url.addQueryParameter("recap", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_media_id_recommendations`(`id`: String, query: WebGetMediaIdRecommendationsQuery): ApiResponse<WebGetMediaIdRecommendationsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("media").addPathSegment(`id`).addPathSegment("recommendations")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`tmdbId`?.let { url.addQueryParameter("tmdbId", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_profiles`(query: WebGetProfilesQuery): ApiResponse<ProfilesResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("profiles")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`includeAvailable`?.let { url.addQueryParameter("includeAvailable", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_profiles`(query: WebPostProfilesQuery, body: WebPostProfilesBody): ApiResponse<WebPostProfilesResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("profiles")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_accounts`(query: WebGetAccountsQuery): ApiResponse<WebGetAccountsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("accounts")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`status`?.let { url.addQueryParameter("status", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_accounts`(query: WebPostAccountsQuery, body: WebPostAccountsBody): ApiResponse<WebPostAccountsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("accounts")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_native_library`(query: WebGetNativeLibraryQuery): ApiResponse<WebGetNativeLibraryResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("native").addPathSegment("library")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`view`?.let { url.addQueryParameter("view", it.toString()) }
        query.`profileId`?.let { url.addQueryParameter("profileId", it.toString()) }
        query.`unmatched`?.let { url.addQueryParameter("unmatched", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_native_library`(query: WebPostNativeLibraryQuery, body: WebPostNativeLibraryBody): ApiResponse<WebPostNativeLibraryResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("native").addPathSegment("library")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_native_stream`(query: WebGetNativeStreamQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("native").addPathSegment("stream")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`fileId`?.let { url.addQueryParameter("fileId", it.toString()) }
        query.`itemId`?.let { url.addQueryParameter("itemId", it.toString()) }
        query.`versionId`?.let { url.addQueryParameter("versionId", it.toString()) }
        query.`hls`?.let { url.addQueryParameter("hls", it.toString()) }
        query.`segment`?.let { url.addQueryParameter("segment", it.toString()) }
        query.`trickplay`?.let { url.addQueryParameter("trickplay", it.toString()) }
        query.`rev`?.let { url.addQueryParameter("rev", it.toString()) }
        query.`asset`?.let { url.addQueryParameter("asset", it.toString()) }
        query.`artwork`?.let { url.addQueryParameter("artwork", it.toString()) }
        query.`subtitle`?.let { url.addQueryParameter("subtitle", it.toString()) }
        query.`index`?.let { url.addQueryParameter("index", it.toString()) }
        query.`sidecar`?.let { url.addQueryParameter("sidecar", it.toString()) }
        query.`subtitleStartTicks`?.let { url.addQueryParameter("subtitleStartTicks", it.toString()) }
        query.`download`?.let { url.addQueryParameter("download", it.toString()) }
        query.`prepare`?.let { url.addQueryParameter("prepare", it.toString()) }
        query.`maxHeight`?.let { url.addQueryParameter("maxHeight", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `web_get_syncplay`(query: WebGetSyncplayQuery): ApiResponse<WebGetSyncplayResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("syncplay")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`code`?.let { url.addQueryParameter("code", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_syncplay`(query: WebPostSyncplayQuery, body: WebPostSyncplayBody): ApiResponse<WebPostSyncplayResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("syncplay")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_search`(query: WebGetSearchQuery): ApiResponse<WebGetSearchResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("search")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`q`?.let { url.addQueryParameter("q", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_downloads`(query: WebGetDownloadsQuery): ApiResponse<WebGetDownloadsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("downloads")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_downloads_manager`(query: WebGetDownloadsManagerQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("downloads").addPathSegment("manager")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`hash`?.let { url.addQueryParameter("hash", it.toString()) }
        query.`profileId`?.let { url.addQueryParameter("profileId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_downloads_manager`(query: WebPostDownloadsManagerQuery, body: WebPostDownloadsManagerBody): ApiResponse<WebPostDownloadsManagerResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("downloads").addPathSegment("manager")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_playback`(query: WebGetPlaybackQuery): ApiResponse<PlaybackResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("playback")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`playbackSessionId`?.let { url.addQueryParameter("playbackSessionId", it.toString()) }
        query.`itemId`.let { url.addQueryParameter("itemId", it.toString()) }
        query.`startTimeTicks`?.let { url.addQueryParameter("startTimeTicks", it.toString()) }
        query.`forceTranscode`?.let { url.addQueryParameter("forceTranscode", it.toString()) }
        query.`canPlayHevc`?.let { url.addQueryParameter("canPlayHevc", it.toString()) }
        query.`receiver`?.let { url.addQueryParameter("receiver", it.toString()) }
        query.`videoCodecs`?.let { url.addQueryParameter("videoCodecs", it.toString()) }
        query.`audioCodecs`?.let { url.addQueryParameter("audioCodecs", it.toString()) }
        query.`videoCapabilities`?.let { url.addQueryParameter("videoCapabilities", it.toString()) }
        query.`maxWidth`?.let { url.addQueryParameter("maxWidth", it.toString()) }
        query.`maxHeight`?.let { url.addQueryParameter("maxHeight", it.toString()) }
        query.`tmdbId`?.let { url.addQueryParameter("tmdbId", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        query.`season`?.let { url.addQueryParameter("season", it.toString()) }
        query.`episode`?.let { url.addQueryParameter("episode", it.toString()) }
        query.`title`?.let { url.addQueryParameter("title", it.toString()) }
        query.`versionId`?.let { url.addQueryParameter("versionId", it.toString()) }
        query.`audioIndex`?.let { url.addQueryParameter("audioIndex", it.toString()) }
        query.`burnSubtitleIndex`?.let { url.addQueryParameter("burnSubtitleIndex", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_playback_progress`(query: WebPostPlaybackProgressQuery, body: WebPostPlaybackProgressBody): ApiResponse<WebPostPlaybackProgressResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("playback").addPathSegment("progress")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_post_playback_import_netflix`(query: WebPostPlaybackImportNetflixQuery, body: WebPostPlaybackImportNetflixBody): ApiResponse<WebPostPlaybackImportNetflixResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("playback").addPathSegment("import-netflix")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_request`(query: WebGetRequestQuery): ApiResponse<WebGetRequestResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("request")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_request`(query: WebPostRequestQuery, body: WebPostRequestBody): ApiResponse<WebPostRequestResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("request")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_preview_stream`(query: WebGetPreviewStreamQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("preview-stream")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`itemId`.let { url.addQueryParameter("itemId", it.toString()) }
        query.`ticks`?.let { url.addQueryParameter("ticks", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `web_get_subtitles`(query: WebGetSubtitlesQuery): ApiResponse<WebGetSubtitlesResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("subtitles")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`itemId`.let { url.addQueryParameter("itemId", it.toString()) }
        query.`mediaSourceId`?.let { url.addQueryParameter("mediaSourceId", it.toString()) }
        query.`versionId`?.let { url.addQueryParameter("versionId", it.toString()) }
        query.`index`?.let { url.addQueryParameter("index", it.toString()) }
        query.`startTimeTicks`?.let { url.addQueryParameter("startTimeTicks", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_trailer`(query: WebGetTrailerQuery): ApiResponse<WebGetTrailerResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("trailer")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`itemId`?.let { url.addQueryParameter("itemId", it.toString()) }
        query.`tmdbId`?.let { url.addQueryParameter("tmdbId", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_stream_torrent`(query: WebGetStreamTorrentQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("stream").addPathSegment("torrent")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`tmdbId`?.let { url.addQueryParameter("tmdbId", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        query.`season`?.let { url.addQueryParameter("season", it.toString()) }
        query.`episode`?.let { url.addQueryParameter("episode", it.toString()) }
        query.`title`?.let { url.addQueryParameter("title", it.toString()) }
        query.`magnet`?.let { url.addQueryParameter("magnet", it.toString()) }
        query.`forceTranscode`?.let { url.addQueryParameter("forceTranscode", it.toString()) }
        query.`canPlayHevc`?.let { url.addQueryParameter("canPlayHevc", it.toString()) }
        query.`receiver`?.let { url.addQueryParameter("receiver", it.toString()) }
        query.`start`?.let { url.addQueryParameter("start", it.toString()) }
        query.`transcode`?.let { url.addQueryParameter("transcode", it.toString()) }
        query.`native`?.let { url.addQueryParameter("native", it.toString()) }
        query.`source`?.let { url.addQueryParameter("source", it.toString()) }
        query.`probe`?.let { url.addQueryParameter("probe", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `web_get_webhook_arr`(query: WebGetWebhookArrQuery): ApiResponse<WebGetWebhookArrResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("webhook").addPathSegment("arr")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_webhook_arr`(query: WebPostWebhookArrQuery, body: WebPostWebhookArrBody): ApiResponse<WebPostWebhookArrResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("webhook").addPathSegment("arr")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_catalog_links`(query: WebGetCatalogLinksQuery): ApiResponse<WebGetCatalogLinksResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("catalog-links")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_books`(query: WebGetBooksQuery): ApiResponse<BooksResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("books")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`q`?.let { url.addQueryParameter("q", it.toString()) }
        query.`offset`?.let { url.addQueryParameter("offset", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_books_search`(query: WebGetBooksSearchQuery): ApiResponse<BookSearchResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("books").addPathSegment("search")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`q`?.let { url.addQueryParameter("q", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_books_book`(query: WebGetBooksBookQuery): ApiResponse<BookDetailResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("books").addPathSegment("book")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`bookId`.let { url.addQueryParameter("bookId", it.toString()) }
        query.`format`?.let { url.addQueryParameter("format", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_books_cover`(query: WebGetBooksCoverQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("books").addPathSegment("cover")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`bookId`.let { url.addQueryParameter("bookId", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `web_get_books_file`(query: WebGetBooksFileQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("books").addPathSegment("file")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`bookId`.let { url.addQueryParameter("bookId", it.toString()) }
        query.`format`?.let { url.addQueryParameter("format", it.toString()) }
        query.`download`?.let { url.addQueryParameter("download", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `web_get_books_queue`(query: WebGetBooksQueueQuery): ApiResponse<BookQueueResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("books").addPathSegment("queue")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_books_progress`(query: WebGetBooksProgressQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("books").addPathSegment("progress")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`bookId`.let { url.addQueryParameter("bookId", it.toString()) }
        query.`format`?.let { url.addQueryParameter("format", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_books_progress`(query: WebPostBooksProgressQuery, body: WebPostBooksProgressBody): ApiResponse<WebPostBooksProgressResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("books").addPathSegment("progress")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_post_books_request`(query: WebPostBooksRequestQuery, body: WebPostBooksRequestBody): ApiResponse<WebPostBooksRequestResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("books").addPathSegment("request")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_post_books_profile_book`(query: WebPostBooksProfileBookQuery, body: WebPostBooksProfileBookBody): ApiResponse<WebPostBooksProfileBookResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("books").addPathSegment("profile-book")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_delete_books_profile_book`(query: WebDeleteBooksProfileBookQuery): ApiResponse<WebDeleteBooksProfileBookResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("books").addPathSegment("profile-book")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`bookId`?.let { url.addQueryParameter("bookId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `web_get_music`(query: WebGetMusicQuery): ApiResponse<MusicResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`q`?.let { url.addQueryParameter("q", it.toString()) }
        query.`mood`?.let { url.addQueryParameter("mood", it.toString()) }
        query.`offset`?.let { url.addQueryParameter("offset", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_music_album`(query: WebGetMusicAlbumQuery): ApiResponse<MusicAlbumResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("album")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`albumId`.let { url.addQueryParameter("albumId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_delete_music_album`(query: WebDeleteMusicAlbumQuery): ApiResponse<WebDeleteMusicAlbumResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("album")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`albumId`?.let { url.addQueryParameter("albumId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `web_get_music_artwork`(query: WebGetMusicArtworkQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("artwork")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`albumId`?.let { url.addQueryParameter("albumId", it.toString()) }
        query.`trackId`?.let { url.addQueryParameter("trackId", it.toString()) }
        query.`id`?.let { url.addQueryParameter("id", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `web_get_music_stream`(query: WebGetMusicStreamQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("stream")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`trackId`.let { url.addQueryParameter("trackId", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `web_get_music_download`(query: WebGetMusicDownloadQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("download")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`trackId`?.let { url.addQueryParameter("trackId", it.toString()) }
        query.`albumId`?.let { url.addQueryParameter("albumId", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `web_get_music_import_status`(query: WebGetMusicImportStatusQuery): ApiResponse<WebGetMusicImportStatusResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("import-status")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_music_request`(query: WebPostMusicRequestQuery, body: WebPostMusicRequestBody): ApiResponse<WebPostMusicRequestResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("request")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_post_music_profile_album`(query: WebPostMusicProfileAlbumQuery, body: WebPostMusicProfileAlbumBody): ApiResponse<WebPostMusicProfileAlbumResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("profile-album")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_delete_music_profile_album`(query: WebDeleteMusicProfileAlbumQuery): ApiResponse<WebDeleteMusicProfileAlbumResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("profile-album")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`albumId`?.let { url.addQueryParameter("albumId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `web_get_music_playlists`(query: WebGetMusicPlaylistsQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("playlists")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`profileId`?.let { url.addQueryParameter("profileId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_music_playlists`(query: WebPostMusicPlaylistsQuery, body: WebPostMusicPlaylistsBody): ApiResponse<WebPostMusicPlaylistsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("playlists")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_post_music_playlists_import`(query: WebPostMusicPlaylistsImportQuery, body: WebPostMusicPlaylistsImportBody): ApiResponse<WebPostMusicPlaylistsImportResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("playlists").addPathSegment("import")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_post_music_playlists_import_spotify`(query: WebPostMusicPlaylistsImportSpotifyQuery, body: WebPostMusicPlaylistsImportSpotifyBody): ApiResponse<WebPostMusicPlaylistsImportSpotifyResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("playlists").addPathSegment("import-spotify")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_post_music_playlists_import_exportify`(query: WebPostMusicPlaylistsImportExportifyQuery, body: WebPostMusicPlaylistsImportExportifyBody): ApiResponse<WebPostMusicPlaylistsImportExportifyResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("playlists").addPathSegment("import-exportify")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_music_playlist`(query: WebGetMusicPlaylistQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("playlist")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`playlistId`?.let { url.addQueryParameter("playlistId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_delete_music_playlist`(query: WebDeleteMusicPlaylistQuery): ApiResponse<WebDeleteMusicPlaylistResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("playlist")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`playlistId`?.let { url.addQueryParameter("playlistId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `web_post_music_playlist_track`(query: WebPostMusicPlaylistTrackQuery, body: WebPostMusicPlaylistTrackBody): ApiResponse<WebPostMusicPlaylistTrackResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("playlist").addPathSegment("track")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_delete_music_playlist_track`(query: WebDeleteMusicPlaylistTrackQuery): ApiResponse<WebDeleteMusicPlaylistTrackResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("music").addPathSegment("playlist").addPathSegment("track")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`playlistId`.let { url.addQueryParameter("playlistId", it.toString()) }
        query.`trackId`.let { url.addQueryParameter("trackId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `web_get_requested`(query: WebGetRequestedQuery): ApiResponse<RequestedResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("requested")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_integrations`(query: WebGetIntegrationsQuery): ApiResponse<IntegrationsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("integrations")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_integrations`(query: WebPostIntegrationsQuery, body: WebPostIntegrationsBody): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("integrations")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_youtube_search`(query: WebGetYoutubeSearchQuery): ApiResponse<YouTubeSearchResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("search")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`q`?.let { url.addQueryParameter("q", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_youtube_mix`(query: WebGetYoutubeMixQuery): ApiResponse<WebGetYoutubeMixResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("mix")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`listId`.let { url.addQueryParameter("listId", it.toString()) }
        query.`seedId`?.let { url.addQueryParameter("seedId", it.toString()) }
        query.`profileId`?.let { url.addQueryParameter("profileId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_youtube_stream`(query: WebGetYoutubeStreamQuery): ApiResponse<YouTubeStreamResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("stream")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`videoId`.let { url.addQueryParameter("videoId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_youtube_stream_video`(query: WebGetYoutubeStreamVideoQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("stream-video")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`videoId`.let { url.addQueryParameter("videoId", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `web_post_youtube_progress`(query: WebPostYoutubeProgressQuery, body: WebPostYoutubeProgressBody): ApiResponse<WebPostYoutubeProgressResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("progress")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_delete_youtube_progress`(query: WebDeleteYoutubeProgressQuery): ApiResponse<WebDeleteYoutubeProgressResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("progress")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`videoId`.let { url.addQueryParameter("videoId", it.toString()) }
        query.`profileId`?.let { url.addQueryParameter("profileId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `web_get_youtube_continue_watching`(query: WebGetYoutubeContinueWatchingQuery): ApiResponse<WebGetYoutubeContinueWatchingResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("continue-watching")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_delete_youtube_continue_watching`(query: WebDeleteYoutubeContinueWatchingQuery): ApiResponse<WebDeleteYoutubeContinueWatchingResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("continue-watching")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`videoId`.let { url.addQueryParameter("videoId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `web_get_youtube_auth`(query: WebGetYoutubeAuthQuery): ApiResponse<WebGetYoutubeAuthResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("auth")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_youtube_auth`(query: WebPostYoutubeAuthQuery, body: WebPostYoutubeAuthBody): ApiResponse<WebPostYoutubeAuthResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("auth")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_delete_youtube_auth`(query: WebDeleteYoutubeAuthQuery): ApiResponse<WebDeleteYoutubeAuthResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("auth")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `web_get_youtube_recommendations`(query: WebGetYoutubeRecommendationsQuery): ApiResponse<WebGetYoutubeRecommendationsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("recommendations")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_youtube_download`(query: WebPostYoutubeDownloadQuery, body: WebPostYoutubeDownloadBody): ApiResponse<WebPostYoutubeDownloadResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("download")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_youtube_subscriptions`(query: WebGetYoutubeSubscriptionsQuery): ApiResponse<YouTubeSubscriptionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("subscriptions")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_youtube_subscriptions`(query: WebPostYoutubeSubscriptionsQuery, body: WebPostYoutubeSubscriptionsBody): ApiResponse<WebPostYoutubeSubscriptionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("subscriptions")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_put_youtube_subscriptions`(query: WebPutYoutubeSubscriptionsQuery, body: WebPutYoutubeSubscriptionsBody): ApiResponse<WebPutYoutubeSubscriptionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("subscriptions")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "PUT", json.encodeToString(body), null)
    }

    fun `web_delete_youtube_subscriptions`(query: WebDeleteYoutubeSubscriptionsQuery): ApiResponse<WebDeleteYoutubeSubscriptionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("subscriptions")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`id`.let { url.addQueryParameter("id", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `web_post_youtube_subscriptions_check`(query: WebPostYoutubeSubscriptionsCheckQuery, body: WebPostYoutubeSubscriptionsCheckBody): ApiResponse<WebPostYoutubeSubscriptionsCheckResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("subscriptions").addPathSegment("check")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_youtube_queue`(query: WebGetYoutubeQueueQuery): ApiResponse<YouTubeQueueResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("queue")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_delete_youtube_queue`(query: WebDeleteYoutubeQueueQuery): ApiResponse<WebDeleteYoutubeQueueResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("queue")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`videoId`.let { url.addQueryParameter("videoId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `web_get_youtube_archive`(query: WebGetYoutubeArchiveQuery): ApiResponse<YouTubeArchiveResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("archive")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_youtube_summary`(query: WebPostYoutubeSummaryQuery, body: WebPostYoutubeSummaryBody): ApiResponse<WebPostYoutubeSummaryResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("summary")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_youtube_stream_local`(query: WebGetYoutubeStreamLocalQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("stream-local")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`path`.let { url.addQueryParameter("path", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `web_get_youtube_thumbnail`(query: WebGetYoutubeThumbnailQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("youtube").addPathSegment("thumbnail")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`path`.let { url.addQueryParameter("path", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `web_get_sessions`(query: WebGetSessionsQuery): ApiResponse<WebGetSessionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("sessions")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`excludeDeviceId`?.let { url.addQueryParameter("excludeDeviceId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_sessions_heartbeat`(query: WebPostSessionsHeartbeatQuery, body: WebPostSessionsHeartbeatBody): ApiResponse<WebPostSessionsHeartbeatResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("sessions").addPathSegment("heartbeat")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_post_sessions_command`(query: WebPostSessionsCommandQuery, body: WebPostSessionsCommandBody): ApiResponse<WebPostSessionsCommandResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("sessions").addPathSegment("command")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_sessions_commands`(query: WebGetSessionsCommandsQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("sessions").addPathSegment("commands")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`deviceId`.let { url.addQueryParameter("deviceId", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `web_get_cast_bridge_devices`(query: WebGetCastBridgeDevicesQuery): ApiResponse<WebGetCastBridgeDevicesResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("cast-bridge").addPathSegment("devices")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_get_cast_bridge_status`(query: WebGetCastBridgeStatusQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("cast-bridge").addPathSegment("status")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`deviceId`?.let { url.addQueryParameter("deviceId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_cast_bridge_load`(query: WebPostCastBridgeLoadQuery, body: JsonElement): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("cast-bridge").addPathSegment("load")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_post_cast_bridge_control`(query: WebPostCastBridgeControlQuery, body: WebPostCastBridgeControlBody): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("cast-bridge").addPathSegment("control")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_recommendations`(query: WebGetRecommendationsQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("recommendations")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`metrics`?.let { url.addQueryParameter("metrics", it.toString()) }
        query.`togetherWith`?.let { url.addQueryParameter("togetherWith", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_recommendations`(query: WebPostRecommendationsQuery, body: WebPostRecommendationsBody): ApiResponse<WebPostRecommendationsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("recommendations")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_get_watchlist`(query: WebGetWatchlistQuery): ApiResponse<WebGetWatchlistResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("watchlist")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_watchlist`(query: WebPostWatchlistQuery, body: WebPostWatchlistBody): ApiResponse<WebPostWatchlistResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("watchlist")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_delete_watchlist`(query: WebDeleteWatchlistQuery): ApiResponse<WebDeleteWatchlistResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("watchlist")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`itemId`.let { url.addQueryParameter("itemId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `web_get_profile_prefs`(query: WebGetProfilePrefsQuery): ApiResponse<WebGetProfilePrefsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("profile-prefs")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`seriesId`?.let { url.addQueryParameter("seriesId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_profile_prefs`(query: WebPostProfilePrefsQuery, body: WebPostProfilePrefsBody): ApiResponse<WebPostProfilePrefsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("profile-prefs")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_delete_profile_prefs`(query: WebDeleteProfilePrefsQuery): ApiResponse<WebDeleteProfilePrefsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("profile-prefs")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`seriesId`.let { url.addQueryParameter("seriesId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `web_get_collections`(query: WebGetCollectionsQuery): ApiResponse<WebGetCollectionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("collections")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `web_post_collections`(query: WebPostCollectionsQuery, body: WebPostCollectionsBody): ApiResponse<WebPostCollectionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("collections")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `web_delete_collections`(query: WebDeleteCollectionsQuery): ApiResponse<WebDeleteCollectionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("collections")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`id`.let { url.addQueryParameter("id", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_get_auto_requests`(query: MobileGetAutoRequestsQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("auto-requests")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_auto_requests`(query: MobilePostAutoRequestsQuery, body: MobilePostAutoRequestsBody): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("auto-requests")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_recommender`(query: MobileGetRecommenderQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("recommender")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`export`?.let { url.addQueryParameter("export", it.toString()) }
        query.`limit`?.let { url.addQueryParameter("limit", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_recommender`(query: MobilePostRecommenderQuery, body: MobilePostRecommenderBody): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("recommender")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_home`(query: MobileGetHomeQuery): ApiResponse<HomeResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("home")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`pageSize`?.let { url.addQueryParameter("pageSize", it.toString()) }
        query.`cursor`?.let { url.addQueryParameter("cursor", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_library_type_`(`type`: String, query: MobileGetLibraryTypeQuery): ApiResponse<LibraryResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("library").addPathSegment(`type`)
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`search`?.let { url.addQueryParameter("search", it.toString()) }
        query.`letter`?.let { url.addQueryParameter("letter", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_categories_type_`(`type`: String, query: MobileGetCategoriesTypeQuery): ApiResponse<MobileGetCategoriesTypeResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("categories").addPathSegment(`type`)
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_media_id_`(`id`: String, query: MobileGetMediaIdQuery): ApiResponse<MediaResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("media").addPathSegment(`id`)
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        query.`recap`?.let { url.addQueryParameter("recap", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_media_id_recommendations`(`id`: String, query: MobileGetMediaIdRecommendationsQuery): ApiResponse<MobileGetMediaIdRecommendationsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("media").addPathSegment(`id`).addPathSegment("recommendations")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`tmdbId`?.let { url.addQueryParameter("tmdbId", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_accounts`(query: MobileGetAccountsQuery): ApiResponse<MobileGetAccountsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("accounts")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`status`?.let { url.addQueryParameter("status", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_accounts`(query: MobilePostAccountsQuery, body: MobilePostAccountsBody): ApiResponse<MobilePostAccountsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("accounts")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_native_library`(query: MobileGetNativeLibraryQuery): ApiResponse<MobileGetNativeLibraryResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("native").addPathSegment("library")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`view`?.let { url.addQueryParameter("view", it.toString()) }
        query.`profileId`?.let { url.addQueryParameter("profileId", it.toString()) }
        query.`unmatched`?.let { url.addQueryParameter("unmatched", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_native_library`(query: MobilePostNativeLibraryQuery, body: MobilePostNativeLibraryBody): ApiResponse<MobilePostNativeLibraryResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("native").addPathSegment("library")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_native_stream`(query: MobileGetNativeStreamQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("native").addPathSegment("stream")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`fileId`?.let { url.addQueryParameter("fileId", it.toString()) }
        query.`itemId`?.let { url.addQueryParameter("itemId", it.toString()) }
        query.`versionId`?.let { url.addQueryParameter("versionId", it.toString()) }
        query.`hls`?.let { url.addQueryParameter("hls", it.toString()) }
        query.`segment`?.let { url.addQueryParameter("segment", it.toString()) }
        query.`trickplay`?.let { url.addQueryParameter("trickplay", it.toString()) }
        query.`rev`?.let { url.addQueryParameter("rev", it.toString()) }
        query.`asset`?.let { url.addQueryParameter("asset", it.toString()) }
        query.`artwork`?.let { url.addQueryParameter("artwork", it.toString()) }
        query.`subtitle`?.let { url.addQueryParameter("subtitle", it.toString()) }
        query.`index`?.let { url.addQueryParameter("index", it.toString()) }
        query.`sidecar`?.let { url.addQueryParameter("sidecar", it.toString()) }
        query.`subtitleStartTicks`?.let { url.addQueryParameter("subtitleStartTicks", it.toString()) }
        query.`download`?.let { url.addQueryParameter("download", it.toString()) }
        query.`prepare`?.let { url.addQueryParameter("prepare", it.toString()) }
        query.`maxHeight`?.let { url.addQueryParameter("maxHeight", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `mobile_get_syncplay`(query: MobileGetSyncplayQuery): ApiResponse<MobileGetSyncplayResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("syncplay")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`code`?.let { url.addQueryParameter("code", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_syncplay`(query: MobilePostSyncplayQuery, body: MobilePostSyncplayBody): ApiResponse<MobilePostSyncplayResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("syncplay")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_search`(query: MobileGetSearchQuery): ApiResponse<MobileGetSearchResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("search")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`q`?.let { url.addQueryParameter("q", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_downloads`(query: MobileGetDownloadsQuery): ApiResponse<MobileGetDownloadsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("downloads")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_downloads_manager`(query: MobileGetDownloadsManagerQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("downloads").addPathSegment("manager")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`hash`?.let { url.addQueryParameter("hash", it.toString()) }
        query.`profileId`?.let { url.addQueryParameter("profileId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_downloads_manager`(query: MobilePostDownloadsManagerQuery, body: MobilePostDownloadsManagerBody): ApiResponse<MobilePostDownloadsManagerResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("downloads").addPathSegment("manager")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_playback`(query: MobileGetPlaybackQuery): ApiResponse<PlaybackResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("playback")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`playbackSessionId`?.let { url.addQueryParameter("playbackSessionId", it.toString()) }
        query.`itemId`.let { url.addQueryParameter("itemId", it.toString()) }
        query.`startTimeTicks`?.let { url.addQueryParameter("startTimeTicks", it.toString()) }
        query.`forceTranscode`?.let { url.addQueryParameter("forceTranscode", it.toString()) }
        query.`canPlayHevc`?.let { url.addQueryParameter("canPlayHevc", it.toString()) }
        query.`receiver`?.let { url.addQueryParameter("receiver", it.toString()) }
        query.`videoCodecs`?.let { url.addQueryParameter("videoCodecs", it.toString()) }
        query.`audioCodecs`?.let { url.addQueryParameter("audioCodecs", it.toString()) }
        query.`videoCapabilities`?.let { url.addQueryParameter("videoCapabilities", it.toString()) }
        query.`maxWidth`?.let { url.addQueryParameter("maxWidth", it.toString()) }
        query.`maxHeight`?.let { url.addQueryParameter("maxHeight", it.toString()) }
        query.`tmdbId`?.let { url.addQueryParameter("tmdbId", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        query.`season`?.let { url.addQueryParameter("season", it.toString()) }
        query.`episode`?.let { url.addQueryParameter("episode", it.toString()) }
        query.`title`?.let { url.addQueryParameter("title", it.toString()) }
        query.`versionId`?.let { url.addQueryParameter("versionId", it.toString()) }
        query.`audioIndex`?.let { url.addQueryParameter("audioIndex", it.toString()) }
        query.`burnSubtitleIndex`?.let { url.addQueryParameter("burnSubtitleIndex", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_request`(query: MobileGetRequestQuery): ApiResponse<MobileGetRequestResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("request")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_request`(query: MobilePostRequestQuery, body: MobilePostRequestBody): ApiResponse<MobilePostRequestResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("request")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_subtitles`(query: MobileGetSubtitlesQuery): ApiResponse<MobileGetSubtitlesResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("subtitles")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`itemId`.let { url.addQueryParameter("itemId", it.toString()) }
        query.`mediaSourceId`?.let { url.addQueryParameter("mediaSourceId", it.toString()) }
        query.`versionId`?.let { url.addQueryParameter("versionId", it.toString()) }
        query.`index`?.let { url.addQueryParameter("index", it.toString()) }
        query.`startTimeTicks`?.let { url.addQueryParameter("startTimeTicks", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_trailer`(query: MobileGetTrailerQuery): ApiResponse<MobileGetTrailerResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("trailer")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`itemId`?.let { url.addQueryParameter("itemId", it.toString()) }
        query.`tmdbId`?.let { url.addQueryParameter("tmdbId", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_stream_torrent`(query: MobileGetStreamTorrentQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("stream").addPathSegment("torrent")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`tmdbId`?.let { url.addQueryParameter("tmdbId", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        query.`season`?.let { url.addQueryParameter("season", it.toString()) }
        query.`episode`?.let { url.addQueryParameter("episode", it.toString()) }
        query.`title`?.let { url.addQueryParameter("title", it.toString()) }
        query.`magnet`?.let { url.addQueryParameter("magnet", it.toString()) }
        query.`forceTranscode`?.let { url.addQueryParameter("forceTranscode", it.toString()) }
        query.`canPlayHevc`?.let { url.addQueryParameter("canPlayHevc", it.toString()) }
        query.`receiver`?.let { url.addQueryParameter("receiver", it.toString()) }
        query.`start`?.let { url.addQueryParameter("start", it.toString()) }
        query.`transcode`?.let { url.addQueryParameter("transcode", it.toString()) }
        query.`native`?.let { url.addQueryParameter("native", it.toString()) }
        query.`source`?.let { url.addQueryParameter("source", it.toString()) }
        query.`probe`?.let { url.addQueryParameter("probe", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `mobile_get_books`(query: MobileGetBooksQuery): ApiResponse<BooksResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("books")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`q`?.let { url.addQueryParameter("q", it.toString()) }
        query.`offset`?.let { url.addQueryParameter("offset", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_books_search`(query: MobileGetBooksSearchQuery): ApiResponse<BookSearchResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("books").addPathSegment("search")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`q`?.let { url.addQueryParameter("q", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_books_book`(query: MobileGetBooksBookQuery): ApiResponse<BookDetailResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("books").addPathSegment("book")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`bookId`.let { url.addQueryParameter("bookId", it.toString()) }
        query.`format`?.let { url.addQueryParameter("format", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_books_cover`(query: MobileGetBooksCoverQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("books").addPathSegment("cover")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`bookId`.let { url.addQueryParameter("bookId", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `mobile_get_books_file`(query: MobileGetBooksFileQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("books").addPathSegment("file")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`bookId`.let { url.addQueryParameter("bookId", it.toString()) }
        query.`format`?.let { url.addQueryParameter("format", it.toString()) }
        query.`download`?.let { url.addQueryParameter("download", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `mobile_get_books_queue`(query: MobileGetBooksQueueQuery): ApiResponse<BookQueueResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("books").addPathSegment("queue")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_books_progress`(query: MobileGetBooksProgressQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("books").addPathSegment("progress")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`bookId`.let { url.addQueryParameter("bookId", it.toString()) }
        query.`format`?.let { url.addQueryParameter("format", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_books_progress`(query: MobilePostBooksProgressQuery, body: MobilePostBooksProgressBody): ApiResponse<MobilePostBooksProgressResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("books").addPathSegment("progress")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_post_books_request`(query: MobilePostBooksRequestQuery, body: MobilePostBooksRequestBody): ApiResponse<MobilePostBooksRequestResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("books").addPathSegment("request")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_post_books_profile_book`(query: MobilePostBooksProfileBookQuery, body: MobilePostBooksProfileBookBody): ApiResponse<MobilePostBooksProfileBookResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("books").addPathSegment("profile-book")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_delete_books_profile_book`(query: MobileDeleteBooksProfileBookQuery): ApiResponse<MobileDeleteBooksProfileBookResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("books").addPathSegment("profile-book")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`bookId`?.let { url.addQueryParameter("bookId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_get_music`(query: MobileGetMusicQuery): ApiResponse<MusicResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`q`?.let { url.addQueryParameter("q", it.toString()) }
        query.`mood`?.let { url.addQueryParameter("mood", it.toString()) }
        query.`offset`?.let { url.addQueryParameter("offset", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_music_album`(query: MobileGetMusicAlbumQuery): ApiResponse<MusicAlbumResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("album")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`albumId`.let { url.addQueryParameter("albumId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_delete_music_album`(query: MobileDeleteMusicAlbumQuery): ApiResponse<MobileDeleteMusicAlbumResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("album")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`albumId`?.let { url.addQueryParameter("albumId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_get_music_artwork`(query: MobileGetMusicArtworkQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("artwork")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`albumId`?.let { url.addQueryParameter("albumId", it.toString()) }
        query.`trackId`?.let { url.addQueryParameter("trackId", it.toString()) }
        query.`id`?.let { url.addQueryParameter("id", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `mobile_get_music_stream`(query: MobileGetMusicStreamQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("stream")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`trackId`.let { url.addQueryParameter("trackId", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `mobile_get_music_download`(query: MobileGetMusicDownloadQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("download")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`trackId`?.let { url.addQueryParameter("trackId", it.toString()) }
        query.`albumId`?.let { url.addQueryParameter("albumId", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `mobile_get_music_import_status`(query: MobileGetMusicImportStatusQuery): ApiResponse<MobileGetMusicImportStatusResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("import-status")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_music_request`(query: MobilePostMusicRequestQuery, body: MobilePostMusicRequestBody): ApiResponse<MobilePostMusicRequestResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("request")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_post_music_profile_album`(query: MobilePostMusicProfileAlbumQuery, body: MobilePostMusicProfileAlbumBody): ApiResponse<MobilePostMusicProfileAlbumResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("profile-album")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_delete_music_profile_album`(query: MobileDeleteMusicProfileAlbumQuery): ApiResponse<MobileDeleteMusicProfileAlbumResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("profile-album")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`albumId`?.let { url.addQueryParameter("albumId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_get_music_playlists`(query: MobileGetMusicPlaylistsQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("playlists")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`profileId`?.let { url.addQueryParameter("profileId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_music_playlists`(query: MobilePostMusicPlaylistsQuery, body: MobilePostMusicPlaylistsBody): ApiResponse<MobilePostMusicPlaylistsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("playlists")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_post_music_playlists_import`(query: MobilePostMusicPlaylistsImportQuery, body: MobilePostMusicPlaylistsImportBody): ApiResponse<MobilePostMusicPlaylistsImportResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("playlists").addPathSegment("import")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_post_music_playlists_import_spotify`(query: MobilePostMusicPlaylistsImportSpotifyQuery, body: MobilePostMusicPlaylistsImportSpotifyBody): ApiResponse<MobilePostMusicPlaylistsImportSpotifyResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("playlists").addPathSegment("import-spotify")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_post_music_playlists_import_exportify`(query: MobilePostMusicPlaylistsImportExportifyQuery, body: MobilePostMusicPlaylistsImportExportifyBody): ApiResponse<MobilePostMusicPlaylistsImportExportifyResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("playlists").addPathSegment("import-exportify")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_music_playlist`(query: MobileGetMusicPlaylistQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("playlist")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`playlistId`?.let { url.addQueryParameter("playlistId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_delete_music_playlist`(query: MobileDeleteMusicPlaylistQuery): ApiResponse<MobileDeleteMusicPlaylistResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("playlist")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`playlistId`?.let { url.addQueryParameter("playlistId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_post_music_playlist_track`(query: MobilePostMusicPlaylistTrackQuery, body: MobilePostMusicPlaylistTrackBody): ApiResponse<MobilePostMusicPlaylistTrackResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("playlist").addPathSegment("track")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_delete_music_playlist_track`(query: MobileDeleteMusicPlaylistTrackQuery): ApiResponse<MobileDeleteMusicPlaylistTrackResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("music").addPathSegment("playlist").addPathSegment("track")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`playlistId`.let { url.addQueryParameter("playlistId", it.toString()) }
        query.`trackId`.let { url.addQueryParameter("trackId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_get_requested`(query: MobileGetRequestedQuery): ApiResponse<RequestedResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("requested")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_integrations`(query: MobileGetIntegrationsQuery): ApiResponse<IntegrationsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("integrations")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_integrations`(query: MobilePostIntegrationsQuery, body: MobilePostIntegrationsBody): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("integrations")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_youtube_search`(query: MobileGetYoutubeSearchQuery): ApiResponse<YouTubeSearchResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("search")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`q`?.let { url.addQueryParameter("q", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_youtube_mix`(query: MobileGetYoutubeMixQuery): ApiResponse<MobileGetYoutubeMixResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("mix")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`listId`.let { url.addQueryParameter("listId", it.toString()) }
        query.`seedId`?.let { url.addQueryParameter("seedId", it.toString()) }
        query.`profileId`?.let { url.addQueryParameter("profileId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_youtube_stream`(query: MobileGetYoutubeStreamQuery): ApiResponse<YouTubeStreamResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("stream")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`videoId`.let { url.addQueryParameter("videoId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_youtube_stream_video`(query: MobileGetYoutubeStreamVideoQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("stream-video")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`videoId`.let { url.addQueryParameter("videoId", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `mobile_post_youtube_progress`(query: MobilePostYoutubeProgressQuery, body: MobilePostYoutubeProgressBody): ApiResponse<MobilePostYoutubeProgressResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("progress")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_delete_youtube_progress`(query: MobileDeleteYoutubeProgressQuery): ApiResponse<MobileDeleteYoutubeProgressResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("progress")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`videoId`.let { url.addQueryParameter("videoId", it.toString()) }
        query.`profileId`?.let { url.addQueryParameter("profileId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_get_youtube_continue_watching`(query: MobileGetYoutubeContinueWatchingQuery): ApiResponse<MobileGetYoutubeContinueWatchingResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("continue-watching")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_delete_youtube_continue_watching`(query: MobileDeleteYoutubeContinueWatchingQuery): ApiResponse<MobileDeleteYoutubeContinueWatchingResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("continue-watching")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`videoId`.let { url.addQueryParameter("videoId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_get_youtube_auth`(query: MobileGetYoutubeAuthQuery): ApiResponse<MobileGetYoutubeAuthResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("auth")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_youtube_auth`(query: MobilePostYoutubeAuthQuery, body: MobilePostYoutubeAuthBody): ApiResponse<MobilePostYoutubeAuthResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("auth")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_delete_youtube_auth`(query: MobileDeleteYoutubeAuthQuery): ApiResponse<MobileDeleteYoutubeAuthResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("auth")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_get_youtube_recommendations`(query: MobileGetYoutubeRecommendationsQuery): ApiResponse<MobileGetYoutubeRecommendationsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("recommendations")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_youtube_download`(query: MobilePostYoutubeDownloadQuery, body: MobilePostYoutubeDownloadBody): ApiResponse<MobilePostYoutubeDownloadResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("download")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_youtube_subscriptions`(query: MobileGetYoutubeSubscriptionsQuery): ApiResponse<YouTubeSubscriptionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("subscriptions")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_youtube_subscriptions`(query: MobilePostYoutubeSubscriptionsQuery, body: MobilePostYoutubeSubscriptionsBody): ApiResponse<MobilePostYoutubeSubscriptionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("subscriptions")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_put_youtube_subscriptions`(query: MobilePutYoutubeSubscriptionsQuery, body: MobilePutYoutubeSubscriptionsBody): ApiResponse<MobilePutYoutubeSubscriptionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("subscriptions")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "PUT", json.encodeToString(body), null)
    }

    fun `mobile_delete_youtube_subscriptions`(query: MobileDeleteYoutubeSubscriptionsQuery): ApiResponse<MobileDeleteYoutubeSubscriptionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("subscriptions")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`id`.let { url.addQueryParameter("id", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_post_youtube_subscriptions_check`(query: MobilePostYoutubeSubscriptionsCheckQuery, body: MobilePostYoutubeSubscriptionsCheckBody): ApiResponse<MobilePostYoutubeSubscriptionsCheckResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("subscriptions").addPathSegment("check")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_youtube_queue`(query: MobileGetYoutubeQueueQuery): ApiResponse<YouTubeQueueResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("queue")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_delete_youtube_queue`(query: MobileDeleteYoutubeQueueQuery): ApiResponse<MobileDeleteYoutubeQueueResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("queue")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`videoId`.let { url.addQueryParameter("videoId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_get_youtube_archive`(query: MobileGetYoutubeArchiveQuery): ApiResponse<YouTubeArchiveResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("archive")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_youtube_summary`(query: MobilePostYoutubeSummaryQuery, body: MobilePostYoutubeSummaryBody): ApiResponse<MobilePostYoutubeSummaryResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("summary")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_youtube_stream_local`(query: MobileGetYoutubeStreamLocalQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("stream-local")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`path`.let { url.addQueryParameter("path", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `mobile_get_youtube_thumbnail`(query: MobileGetYoutubeThumbnailQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("youtube").addPathSegment("thumbnail")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`path`.let { url.addQueryParameter("path", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `mobile_get_sessions`(query: MobileGetSessionsQuery): ApiResponse<MobileGetSessionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("sessions")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`excludeDeviceId`?.let { url.addQueryParameter("excludeDeviceId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_sessions_heartbeat`(query: MobilePostSessionsHeartbeatQuery, body: MobilePostSessionsHeartbeatBody): ApiResponse<MobilePostSessionsHeartbeatResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("sessions").addPathSegment("heartbeat")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_post_sessions_command`(query: MobilePostSessionsCommandQuery, body: MobilePostSessionsCommandBody): ApiResponse<MobilePostSessionsCommandResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("sessions").addPathSegment("command")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_sessions_commands`(query: MobileGetSessionsCommandsQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("sessions").addPathSegment("commands")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`deviceId`.let { url.addQueryParameter("deviceId", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `mobile_get_recommendations`(query: MobileGetRecommendationsQuery): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("recommendations")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`metrics`?.let { url.addQueryParameter("metrics", it.toString()) }
        query.`togetherWith`?.let { url.addQueryParameter("togetherWith", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_recommendations`(query: MobilePostRecommendationsQuery, body: MobilePostRecommendationsBody): ApiResponse<MobilePostRecommendationsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("recommendations")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_watchlist`(query: MobileGetWatchlistQuery): ApiResponse<MobileGetWatchlistResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("watchlist")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_watchlist`(query: MobilePostWatchlistQuery, body: MobilePostWatchlistBody): ApiResponse<MobilePostWatchlistResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("watchlist")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_delete_watchlist`(query: MobileDeleteWatchlistQuery): ApiResponse<MobileDeleteWatchlistResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("watchlist")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`itemId`.let { url.addQueryParameter("itemId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_get_profile_prefs`(query: MobileGetProfilePrefsQuery): ApiResponse<MobileGetProfilePrefsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("profile-prefs")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`seriesId`?.let { url.addQueryParameter("seriesId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_profile_prefs`(query: MobilePostProfilePrefsQuery, body: MobilePostProfilePrefsBody): ApiResponse<MobilePostProfilePrefsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("profile-prefs")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_delete_profile_prefs`(query: MobileDeleteProfilePrefsQuery): ApiResponse<MobileDeleteProfilePrefsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("profile-prefs")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`seriesId`.let { url.addQueryParameter("seriesId", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_get_collections`(query: MobileGetCollectionsQuery): ApiResponse<MobileGetCollectionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("collections")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_collections`(query: MobilePostCollectionsQuery, body: MobilePostCollectionsBody): ApiResponse<MobilePostCollectionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("collections")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_delete_collections`(query: MobileDeleteCollectionsQuery): ApiResponse<MobileDeleteCollectionsResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("collections")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`id`.let { url.addQueryParameter("id", it.toString()) }
        return execute(url.build().toString(), "DELETE", null, null)
    }

    fun `mobile_get_discovery`(query: MobileGetDiscoveryQuery): ApiResponse<MobileGetDiscoveryResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("discovery")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_capabilities`(query: MobileGetCapabilitiesQuery): ApiResponse<Capabilities> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("capabilities")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_auth_users`(query: MobileGetAuthUsersQuery): ApiResponse<MobileGetAuthUsersResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("auth").addPathSegment("users")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_auth_login`(query: MobilePostAuthLoginQuery, body: MobilePostAuthLoginBody): ApiResponse<MobilePostAuthLoginResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("auth").addPathSegment("login")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_post_auth_pair`(query: MobilePostAuthPairQuery, body: MobilePostAuthPairBody): ApiResponse<MobilePostAuthPairResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("auth").addPathSegment("pair")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_profiles`(query: MobileGetProfilesQuery): ApiResponse<MobileGetProfilesResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("profiles")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_profiles`(query: MobilePostProfilesQuery, body: MobilePostProfilesBody): ApiResponse<MobilePostProfilesResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("profiles")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_post_profiles_select`(query: MobilePostProfilesSelectQuery, body: MobilePostProfilesSelectBody): ApiResponse<MobilePostProfilesSelectResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("profiles").addPathSegment("select")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_profiles_status`(query: MobileGetProfilesStatusQuery): ApiResponse<MobileGetProfilesStatusResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("profiles").addPathSegment("status")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_session_status`(query: MobileGetSessionStatusQuery): ApiResponse<MobileGetSessionStatusResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("session").addPathSegment("status")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_profiles_users`(query: MobileGetProfilesUsersQuery): ApiResponse<MobileGetProfilesUsersResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("profiles").addPathSegment("users")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_profiles_users`(query: MobilePostProfilesUsersQuery, body: MobilePostProfilesUsersBody): ApiResponse<MobilePostProfilesUsersResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("profiles").addPathSegment("users")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_continue_watching`(query: MobileGetContinueWatchingQuery): ApiResponse<MobileGetContinueWatchingResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("continue-watching")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_episodes`(query: MobileGetEpisodesQuery): ApiResponse<MobileGetEpisodesResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("episodes")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`itemId`.let { url.addQueryParameter("itemId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_post_watched`(query: MobilePostWatchedQuery, body: MobilePostWatchedBody): ApiResponse<MobilePostWatchedResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("watched")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_post_progress`(query: MobilePostProgressQuery, body: MobilePostProgressBody): ApiResponse<MobilePostProgressResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("progress")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "POST", json.encodeToString(body), null)
    }

    fun `mobile_get_media_id_collection`(`id`: String, query: MobileGetMediaIdCollectionQuery): ApiResponse<MobileGetMediaIdCollectionResponse> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("media").addPathSegment(`id`).addPathSegment("collection")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        return execute(url.build().toString(), "GET", null, null)
    }

    fun `mobile_get_image`(query: MobileGetImageQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("image")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`itemId`?.let { url.addQueryParameter("itemId", it.toString()) }
        query.`url`?.let { url.addQueryParameter("url", it.toString()) }
        query.`type`?.let { url.addQueryParameter("type", it.toString()) }
        query.`tag`?.let { url.addQueryParameter("tag", it.toString()) }
        query.`maxWidth`?.let { url.addQueryParameter("maxWidth", it.toString()) }
        query.`maxHeight`?.let { url.addQueryParameter("maxHeight", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `mobile_get_parental_resource`(query: MobileGetParentalResourceQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("parental-resource")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`ticket`.let { url.addQueryParameter("ticket", it.toString()) }
        return executeStream(url.build().toString(), "GET", null, range)
    }

    fun `mobile_head_parental_resource`(query: MobileHeadParentalResourceQuery, range: String? = null): okhttp3.Response {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment("parental-resource")
        query.`userId`?.let { url.addQueryParameter("userId", it.toString()) }
        query.`ticket`.let { url.addQueryParameter("ticket", it.toString()) }
        return executeStream(url.build().toString(), "HEAD", null, range)
    }

    fun `mobile_options__path_`(`path`: String): ApiResponse<JsonElement> {
        val url = baseUrl.toHttpUrl().newBuilder().addPathSegment("api").addPathSegment("mobile").addPathSegment("v1").addPathSegment(`path`)

        return execute(url.build().toString(), "OPTIONS", null, null)
    }
}
