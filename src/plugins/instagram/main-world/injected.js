/**
 * Social Media Downloader — Instagram Main World Injected Script
 * Runs in the PAGE execution context to query Polaris GraphQL and harvest tokens.
 */

(function () {
  'use strict';

  if (typeof window !== 'undefined' && window.top && window !== window.top) return;
  if (window.__SMD_IG_INJECTED__) return;
  window.__SMD_IG_INJECTED__ = true;

  // Verified GraphQL Doc IDs from Instagram Web / Relay (Updated with 2026-11 capture)
  const DOC_IDS = {
    IG_ProfilePageContent: '40158838120366999',
    IG_ProfilePosts: '29682302384688964',
    IG_ProfilePostsTabContent_connection: '29246820014972723',
    IG_ProfileStoryHighlightsTray: '26970053832668570',
    IG_StoriesHighlightsPage: '28325328583775973',
    IG_StoriesHighlightsPagePagination: '28338439489156504',
    IG_StoriesV3ReelPageStandalone: '28739385832429456'
  };

  // Known fallback Doc IDs for backwards-compatibility with replay captures and rollout variants
  const FALLBACK_DOC_IDS = {
    PolarisProfilePageContentQuery: ['40158838120366999', '28717443601247930', '28036671149327607', '28191674790485375'],
    PolarisProfilePostsQuery: ['29682302384688964', '29156678094015645', '28379418928391013', '26519258537772635'],
    PolarisProfilePostsTabContentQuery_connection: ['29246820014972723', '28544666141895803', '28975909992013618', '27672504985785333'],
    PolarisProfileStoryHighlightsTrayContentQuery: ['26970053832668570', '38168009559465141'],
    PolarisStoriesV3HighlightsPageQuery: ['28325328583775973', '28730445686541844'],
    PolarisStoriesV3HighlightsPagePaginationQuery: ['28338439489156504'],
    PolarisStoriesV3ReelPageStandaloneQuery: ['28739385832429456', '28449850404637481']
  };

  function resolveDocId(friendlyName, defaultDocId) {
    if (typeof window !== 'undefined') {
      if (window.__SMD_DOC_IDS__ && window.__SMD_DOC_IDS__[friendlyName]) {
        return window.__SMD_DOC_IDS__[friendlyName];
      }
      if (typeof window.require === 'function' && friendlyName) {
        try {
          const mod = window.require(`${friendlyName}_instagramRelayOperation`);
          if (typeof mod === 'string' && /^\d+$/.test(mod)) {
            return mod;
          }
        } catch (e) {}
      }
    }
    return defaultDocId;
  }

  const session = {
    nonce: null,
    fb_dtsg: null,
    jazoest: null,
    userId: null,
    csrfToken: null,
    lsd: null,
    appId: '936619743392459',
    asbdId: '359341'
  };

  let isScanCancelled = false;
  let scanGeneration = 0;

  function beginScan(generation) {
    scanGeneration = Number.isInteger(generation) ? generation : scanGeneration + 1;
    isScanCancelled = false;
    return scanGeneration;
  }

  function scanIsCurrent(generation) {
    return generation === scanGeneration && !isScanCancelled;
  }

  function calculateJazoest(dtsg) {
    if (!dtsg) return null;
    let sum = 0;
    for (let i = 0; i < dtsg.length; i++) sum += dtsg.charCodeAt(i);
    return '2' + sum;
  }

  function getCookie(name) {
    const value = `; ${document.cookie}`;
    const parts = value.split(`; ${name}=`);
    if (parts.length === 2) return parts.pop().split(';').shift();
    return null;
  }

  function refreshSessionTokens() {
    session.csrfToken = getCookie('csrftoken') || session.csrfToken;
    session.userId = getCookie('ds_user_id') || session.userId;

    if (typeof window.require === 'function') {
      try {
        const dtsgInitial = window.require('DTSGInitialData');
        if (dtsgInitial?.token) session.fb_dtsg = dtsgInitial.token;
      } catch (e) {}

      try {
        const dtsg = window.require('DTSG');
        if (dtsg && typeof dtsg.getToken === 'function') session.fb_dtsg = dtsg.getToken() || session.fb_dtsg;
      } catch (e) {}

      try {
        const lsdModule = window.require('LSD');
        if (lsdModule?.token) session.lsd = lsdModule.token;
      } catch (e) {}

      try {
        const currentUser = window.require('CurrentUserInitialData');
        if (currentUser?.USER_ID && currentUser.USER_ID !== '0') session.userId = currentUser.USER_ID;
      } catch (e) {}
    }

    if (window._sharedData?.config) {
      session.csrfToken = window._sharedData.config.csrf_token || session.csrfToken;
      session.userId = window._sharedData.config.viewerId || session.userId;
      if (window._sharedData.config.lsd) session.lsd = window._sharedData.config.lsd;
    }

    if (!session.fb_dtsg) {
      const dtsgInput = /** @type {HTMLInputElement | null} */ (document.querySelector('input[name="fb_dtsg"]'));
      if (dtsgInput?.value) session.fb_dtsg = dtsgInput.value;
    }

    if (!session.lsd) {
      const lsdInput = /** @type {HTMLInputElement | null} */ (document.querySelector('input[name="lsd"]'));
      if (lsdInput?.value) session.lsd = lsdInput.value;
    }

    if (!session.fb_dtsg || !session.lsd) {
      const scripts = document.querySelectorAll('script:not([src])');
      for (const s of scripts) {
        const text = s.textContent || '';
        if (!session.fb_dtsg) {
          const m = text.match(/\["DTSGInitialData",\[\],\{"token":"([^"]+)"\}/) ||
                    text.match(/"token":"(NAf[A-Za-z0-9_\-:]+)"/);
          if (m && m[1]) session.fb_dtsg = m[1];
        }
        if (!session.lsd) {
          const mLsd = text.match(/"LSD",\[\],\{"token":"([^"]+)"\}/) ||
                       text.match(/"lsd":"([^"]+)"/);
          if (mLsd && mLsd[1]) session.lsd = mLsd[1];
        }
      }
    }

    if (session.fb_dtsg) {
      session.jazoest = calculateJazoest(session.fb_dtsg);
    }
  }

  refreshSessionTokens();

  async function performGraphQLQuery(docId, friendlyName, variables, retries = 2) {
    refreshSessionTokens();
    const primaryDocId = resolveDocId(friendlyName, docId);
    const candidateDocIds = [primaryDocId];
    if (friendlyName && FALLBACK_DOC_IDS[friendlyName]) {
      for (const fallback of FALLBACK_DOC_IDS[friendlyName]) {
        if (!candidateDocIds.includes(fallback)) candidateDocIds.push(fallback);
      }
    }

    const endpoints = [
      'https://www.instagram.com/graphql/query',
      'https://www.instagram.com/api/graphql'
    ];

    let lastError = null;

    for (let c = 0; c < candidateDocIds.length; c++) {
      const activeDocId = candidateDocIds[c];
      const params = new URLSearchParams();
      params.append('doc_id', activeDocId);
      params.append('variables', typeof variables === 'string' ? variables : JSON.stringify(variables));
      if (friendlyName) params.append('fb_api_req_friendly_name', friendlyName);
      params.append('fb_api_caller_class', 'RelayModern');
      params.append('server_timestamps', 'true');
      params.append('__a', '1');
      params.append('__d', 'www');
      params.append('__comet_req', '7');
      if (session.fb_dtsg) params.append('fb_dtsg', session.fb_dtsg);
      if (session.jazoest) params.append('jazoest', session.jazoest);
      if (session.lsd) params.append('lsd', session.lsd);
      if (session.userId) params.append('av', session.userId);

      const headers = {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Requested-With': 'XMLHttpRequest',
        'X-IG-App-ID': session.appId,
        'X-ASBD-ID': session.asbdId
      };
      if (friendlyName) headers['X-FB-Friendly-Name'] = friendlyName;
      if (session.csrfToken) headers['X-CSRFToken'] = session.csrfToken;

      for (let attempt = 0; attempt <= retries; attempt++) {
        const endpoint = endpoints[attempt % endpoints.length];
        try {
          const response = await fetch(endpoint, {
            method: 'POST',
            headers,
            body: params.toString(),
            credentials: 'include'
          });

          if (response.ok) {
            const contentType = response.headers?.get?.('content-type') || '';
            if (/text\/html/i.test(contentType)) {
              const authErr = Object.assign(new Error('GraphQL returned HTML (authentication required)'), {
                code: 'AUTHENTICATION_REQUIRED',
                fatal: true
              });
              throw authErr;
            }
            const data = await response.json();
            if (data?.errors?.length && (!data.data || Object.keys(data.data).length === 0)) {
              throw new Error(`GraphQL query error: ${data.errors[0]?.message || 'Unknown error'}`);
            }
            return data;
          }

          console.warn(`[SMD IG Injected] Query ${friendlyName} (${activeDocId}) returned HTTP ${response.status} on attempt ${attempt + 1}.`);
          if (response.status === 429) {
            throw Object.assign(new Error('GraphQL rate limited: HTTP 429'), {
              code: 'RATE_LIMITED',
              fatal: true
            });
          }
          if (response.status === 401 || response.status === 403) {
            throw Object.assign(new Error(`GraphQL authentication failed: HTTP ${response.status}`), {
              code: 'AUTHENTICATION_REQUIRED',
              fatal: true
            });
          }
          if (attempt < retries) {
            await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
            refreshSessionTokens();
          } else {
            lastError = new Error(`GraphQL request failed: HTTP ${response.status}`);
          }
        } catch (e) {
          lastError = e;
          if (e?.fatal) {
            throw e;
          }
          if (e.message && (e.message.includes('Request differs') || e.message.includes('query error') || e.message.includes('400') || e.message.includes('404'))) {
            break;
          }
          console.warn(`[SMD IG Injected] Query ${friendlyName} (${activeDocId}) exception on attempt ${attempt + 1}:`, e?.message || 'unknown');
          if (attempt < retries) {
            await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
            refreshSessionTokens();
          } else {
            break;
          }
        }
      }
    }

    throw lastError || new Error(`GraphQL query ${friendlyName} failed`);
  }

  async function fetchProfile(username, generation = undefined) {
    refreshSessionTokens();

    let targetUserId = null;
    /** @type {any} */
    let fallbackInfo = null;

    // Step 1: Resolve the target numeric user ID from the page's own inline scripts.
    // The legacy REST web_profile_info endpoint is no longer used by Instagram's web client and
    // answers HTTP 404 even for authenticated sessions (observed 2026-11-29), so it is only
    // probed as a last resort after every local and GraphQL source has failed.
    if (typeof document !== 'undefined') {
      try {
        const scripts = document.querySelectorAll('script:not([src])');
        for (const s of scripts) {
          const text = s.textContent || '';
          if (!text) continue;
          const lowerText = text.toLowerCase();
          const targetLower = username.toLowerCase();
          const relatesToTarget = lowerText.includes(targetLower) || lowerText.includes('profilepage') || lowerText.includes('polarisprofile');
          if (!relatesToTarget) continue;

          const m = text.match(/"profile_id":"(\d+)"/) ||
                    text.match(/"page_id":"profilePage_(\d+)"/) ||
                    text.match(/"props":\{"id":"(\d+)"[^}]*"profilePage/) ||
                    text.match(/"container_id":"(\d+)"/) ||
                    text.match(/"target_id":"(\d+)"/);
          const matchesTargetUsername = lowerText.includes(`"username":"${targetLower}"`) ||
                                        lowerText.includes(`"username": "${targetLower}"`);
          if (m && m[1] && m[1] !== '0' && (m[1] !== session.userId || matchesTargetUsername)) {
            targetUserId = m[1];
            break;
          }
        }
      } catch (e) {
        console.warn('[SMD IG Injected] script user ID extraction error:', e);
      }
    }

    // A single existing feed page provides the target ID when the page exposes no numeric ID;
    // never use the viewer ID.
    if (!targetUserId) {
      const nodes = await fetchAllPosts(username, 1, null, generation);
      const user = nodes.map(node => node.user).find(user =>
        user?.username?.toLowerCase() === username.toLowerCase() && (user.pk || user.id));
      if (user) {
        targetUserId = String(user.pk || user.id);
        fallbackInfo = { id: targetUserId, pk: targetUserId, username: user.username,
          fullName: user.full_name, profilePicUrl: user.profile_pic_url,
          hdProfilePicUrl: user.hd_profile_pic_url_info?.url || user.profile_pic_url };
      }
    }

    // Step 2: Query PolarisProfilePageContentQuery using target's numeric ID to extract true 1080x1080 uncropped avatar
    if (targetUserId) {
      try {
        const variables = {
          enable_integrity_filters: true,
          id: targetUserId,
          __relay_internal__pv__PolarisCannesGuardianExperienceEnabledrelayprovider: true,
          __relay_internal__pv__PolarisCASB976ProfileEnabledrelayprovider: false,
          __relay_internal__pv__PolarisProfileInformTreatmentBannerEnabledrelayprovider: false,
          __relay_internal__pv__PolarisWebSchoolsEnabledrelayprovider: false,
          __relay_internal__pv__PolarisProfileRingsGradientEnabledrelayprovider: true,
          __relay_internal__pv__PolarisDSA16EntrypointEnabledrelayprovider: false,
          __relay_internal__pv__PolarisRepostsConsumptionEnabledrelayprovider: true,
          __relay_internal__pv__PolarisShortDramaEnabledrelayprovider: true
        };
        const json = await performGraphQLQuery(DOC_IDS.IG_ProfilePageContent, 'PolarisProfilePageContentQuery', variables);
        const user = json.data?.user;
        if (user?.hd_profile_pic_url_info?.url) {
          return {
            ...(fallbackInfo || {}),
            id: targetUserId,
            pk: targetUserId,
            username: user.username || username,
            fullName: user.full_name || fallbackInfo?.fullName,
            hdProfilePicUrl: user.hd_profile_pic_url_info.url,
            profilePicUrl: user.profile_pic_url || fallbackInfo?.profilePicUrl,
            mediaCount: user.media_count ?? fallbackInfo?.mediaCount,
            followerCount: user.follower_count ?? fallbackInfo?.followerCount
          };
        }
      } catch (e) {
        console.warn('[SMD IG Injected] PolarisProfilePageContentQuery fallback:', e?.message || 'error');
      }
    }

    // Step 3: Check inline DOM scripts for 1080p avatar
    try {
      const scripts = typeof document !== 'undefined' ? document.querySelectorAll('script:not([src])') : [];
      for (const s of scripts) {
        const text = s.textContent || '';
        if (text.includes('hd_profile_pic_url_info') && text.includes('1080')) {
          const m = text.match(/"hd_profile_pic_url_info":\{"url":"([^"]+)"/);
          if (m && m[1]) {
            const rawHdUrl = m[1].replace(/\\u0026/g, '&').replace(/\\\//g, '/');
            return {
              ...(fallbackInfo || { username, id: targetUserId || 'profile' }),
              id: targetUserId || fallbackInfo?.id || undefined,
              pk: targetUserId || fallbackInfo?.pk || undefined,
              hdProfilePicUrl: rawHdUrl
            };
          }
        }
      }
    } catch (e) {}

    // Step 4: Extract avatar and metadata from DOM meta tags and header elements
    let domAvatar = null;
    let domFullName = null;
    if (typeof document !== 'undefined') {
      try {
        const ogImg = document.querySelector('meta[property="og:image"]')?.getAttribute('content');
        if (ogImg && !ogImg.includes('static.cdninstagram.com/rsrc.php')) {
          domAvatar = ogImg;
        }
        if (!domAvatar) {
          const headerImg = /** @type {HTMLImageElement | null} */ (document.querySelector('header img, main header img, img[alt*="profile"], img[alt*="perfil"]'));
          if (headerImg?.src && !headerImg.src.startsWith('data:')) {
            domAvatar = headerImg.src;
          }
        }
        const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content');
        if (ogTitle) {
          const matchTitle = ogTitle.match(/^([^(]+)\s*\(@/);
          if (matchTitle && matchTitle[1]) domFullName = matchTitle[1].trim();
        }
      } catch (e) {}
    }

    // Step 5: Last-resort legacy REST lookup. The web client stopped using this endpoint and it
    // answers HTTP 404 even for authenticated sessions, so it only runs when no local or GraphQL
    // source produced a numeric ID, profile fallback or avatar.
    if (!targetUserId && !fallbackInfo && !domAvatar) {
      try {
        const restUrl = `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`;
        const headers = {
          'X-IG-App-ID': session.appId,
          'X-ASBD-ID': session.asbdId,
          'X-Requested-With': 'XMLHttpRequest'
        };
        if (session.csrfToken) headers['X-CSRFToken'] = session.csrfToken;

        const res = await fetch(restUrl, { headers, credentials: 'include' });
        if (res.ok) {
          const json = await res.json();
          const user = json.data?.user;
          if (user) {
            targetUserId = String(user.id || user.fbid_v2 || user.pk || '');
            const hdPic = user.hd_profile_pic_url_info?.url || user.profile_pic_url_hd || user.profile_pic_url;
            fallbackInfo = {
              id: targetUserId,
              pk: targetUserId,
              username: user.username || username,
              fullName: user.full_name,
              profilePicUrl: user.profile_pic_url,
              hdProfilePicUrl: hdPic,
              mediaCount: user.edge_owner_to_timeline_media?.count || 0,
              followerCount: user.edge_followed_by?.count || 0
            };
          }
        }
      } catch (e) {
        console.warn('[SMD IG Injected] web_profile_info error:', e);
      }
    }

    if (fallbackInfo || targetUserId || domAvatar) {
      return {
        ...(fallbackInfo || {}),
        id: targetUserId || fallbackInfo?.id || undefined,
        pk: targetUserId || fallbackInfo?.pk || undefined,
        username: fallbackInfo?.username || username,
        fullName: fallbackInfo?.fullName || domFullName || null,
        hdProfilePicUrl: fallbackInfo?.hdProfilePicUrl || domAvatar || null,
        profilePicUrl: fallbackInfo?.profilePicUrl || domAvatar || null
      };
    }

    return { username, hdProfilePicUrl: null };
  }

  async function fetchAllPosts(username, maxCount = 5000, onBatch = null, generation = undefined) {
    generation = generation ?? beginScan();
    /** @type {any[] & { scanStatus?: string }} */
    const allRawNodes = [];
    let endCursor = null;
    const seenCursors = new Set();
    let hasNextPage = true;
    let pageCount = 0;
    let hadFailure = false;
    let pageSize = 33;
    const FALLBACK_PAGE_SIZE = 12;

    while (hasNextPage && allRawNodes.length < maxCount && scanIsCurrent(generation)) {
      pageCount++;
      let queryRes = null;

      if (pageCount === 1) {
        const variables = {
          data: {
            count: pageSize,
            include_reel_media_seen_timestamp: true,
            include_relationship_info: true,
            latest_besties_reel_media: true,
            latest_reel_media: true
          },
          username,
          __relay_internal__pv__PolarisMultiCaptionCarouselEnabledrelayprovider: true,
          __relay_internal__pv__PolarisShortDramaEnabledrelayprovider: false,
          __relay_internal__pv__PolarisSEOIsCrawlerrelayprovider: false,
          __relay_internal__pv__PolarisProductTagIndicatorEnabledrelayprovider: false,
          __relay_internal__pv__PolarisThreadsStyleCommentsEnabledrelayprovider: false,
          __relay_internal__pv__PolarisReelsRecoDebugOverlayEnabledrelayprovider: false
        };
        try {
          queryRes = await performGraphQLQuery(DOC_IDS.IG_ProfilePosts, 'PolarisProfilePostsQuery', variables);
        } catch (e) {
          console.warn(`[SMD IG Injected] Page 1 query error:`, e);
          hadFailure = true;
          // Fallback to connection query if initial query fails
          try {
            const connVars = {
              after: null,
              before: null,
              data: {
                count: FALLBACK_PAGE_SIZE,
                include_reel_media_seen_timestamp: true,
                include_relationship_info: true,
                latest_besties_reel_media: true,
                latest_reel_media: true
              },
              first: FALLBACK_PAGE_SIZE,
              include_multi_captions: true,
              last: null,
              username,
              __relay_internal__pv__PolarisMultiCaptionCarouselEnabledrelayprovider: true,
              __relay_internal__pv__PolarisShortDramaEnabledrelayprovider: false,
              __relay_internal__pv__PolarisSEOIsCrawlerrelayprovider: false,
              __relay_internal__pv__PolarisThreadsStyleCommentsEnabledrelayprovider: false,
              __relay_internal__pv__PolarisReelsRecoDebugOverlayEnabledrelayprovider: false
            };
            queryRes = await performGraphQLQuery(DOC_IDS.IG_ProfilePostsTabContent_connection, 'PolarisProfilePostsTabContentQuery_connection', connVars);
          } catch (e2) {
            console.error('[SMD IG Injected] Page 1 connection fallback also failed:', e2);
            hadFailure = true;
            break;
          }
        }
      } else {
        const variables = {
          after: endCursor,
          before: null,
          data: {
            count: pageSize,
            include_reel_media_seen_timestamp: true,
            include_relationship_info: true,
            latest_besties_reel_media: true,
            latest_reel_media: true
          },
          first: pageSize,
          include_multi_captions: true,
          last: null,
          username,
          __relay_internal__pv__PolarisMultiCaptionCarouselEnabledrelayprovider: true,
          __relay_internal__pv__PolarisShortDramaEnabledrelayprovider: false,
          __relay_internal__pv__PolarisSEOIsCrawlerrelayprovider: false,
          __relay_internal__pv__PolarisProductTagIndicatorEnabledrelayprovider: false,
          __relay_internal__pv__PolarisThreadsStyleCommentsEnabledrelayprovider: false,
          __relay_internal__pv__PolarisReelsRecoDebugOverlayEnabledrelayprovider: false
        };
        try {
          queryRes = await performGraphQLQuery(DOC_IDS.IG_ProfilePostsTabContent_connection, 'PolarisProfilePostsTabContentQuery_connection', variables);
        } catch (e) {
          console.error(`[SMD IG Injected] Page ${pageCount} query error:`, e);
          hadFailure = true;
          break;
        }
      }

      const timeline = queryRes?.data?.xdt_api__v1__feed__user_timeline_graphql_connection ||
                       queryRes?.data?.user?.edge_owner_to_timeline_media;

      if (!timeline || !Array.isArray(timeline.edges)) {
        console.warn('[SMD IG Injected] No timeline edges found in response.');
        hadFailure = true;
        break;
      }
      const pageEdges = timeline.edges;
      const batchNodes = [];
      let brokenEdge = pageEdges.length === 0 && Boolean(queryRes.errors?.length);
      for (const edge of pageEdges) {
        const node = edge?.node || edge;
        if (!node || typeof node !== 'object' || !(node.id || node.pk)) {
          brokenEdge = true;
          continue;
        }
        const hasMedia = Boolean(
          node.image_versions2?.candidates?.length ||
          node.video_versions?.length ||
          node.carousel_media?.length ||
          node.display_url
        );
        if (!hasMedia && queryRes.errors?.length) {
          brokenEdge = true;
        }
        allRawNodes.push(node);
        batchNodes.push(node);
      }
      if (brokenEdge) {
        hadFailure = true;
      } else if (queryRes.errors?.length) {
        console.warn('[SMD IG Injected] Non-fatal GraphQL field warning on timeline page:', queryRes.errors[0]?.message);
      }

      console.log(`[SMD IG Injected] Page ${pageCount} parsed ${batchNodes.length} nodes (Total so far: ${allRawNodes.length}).`);

      if (!scanIsCurrent(generation)) break;
      if (typeof onBatch === 'function' && batchNodes.length > 0) {
        onBatch(batchNodes, allRawNodes.length);
      }

      const pageInfo = timeline.page_info;
      if (pageInfo && pageInfo.has_next_page && pageInfo.end_cursor && pageEdges.length > 0 && !seenCursors.has(pageInfo.end_cursor)) {
        seenCursors.add(pageInfo.end_cursor);
        endCursor = pageInfo.end_cursor;
        hasNextPage = true;
        if (pageEdges.length < pageSize && pageSize !== FALLBACK_PAGE_SIZE) {
          pageSize = FALLBACK_PAGE_SIZE;
        }
        await new Promise(r => setTimeout(r, 450));
        if (!scanIsCurrent(generation)) break;
      } else {
        console.info('[SMD IG Injected] Reached last page of timeline posts.');
        hasNextPage = false;
      }
    }

    allRawNodes.scanStatus = !scanIsCurrent(generation)
      ? 'cancelled'
      : (hadFailure
        ? (allRawNodes.length ? 'partial' : 'network_failure')
        : (allRawNodes.length ? 'success' : 'empty'));
    return allRawNodes;
  }

  async function fetchStories(userId, generation = undefined) {
    generation = generation ?? beginScan();
    if (!userId) return { items: [], status: 'empty' };
    refreshSessionTokens();

    // 1. Primary: GraphQL PolarisStoriesV3ReelPageStandaloneQuery
    try {
      const variables = {
        is_highlight: false,
        media_id: null,
        reel_ids_arr: [String(userId)],
        __relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider: true
      };
      const json = await performGraphQLQuery(
        DOC_IDS.IG_StoriesV3ReelPageStandalone,
        'PolarisStoriesV3ReelPageStandaloneQuery',
        variables
      );
      if (!scanIsCurrent(generation)) return { items: [], status: 'cancelled' };
      const reelsMedia = json.data?.xdt_api__v1__feed__reels_media?.reels_media;
      if (Array.isArray(reelsMedia)) {
        const userReel = reelsMedia.find(r => String(r.id) === String(userId)) || reelsMedia[0];
        const items = Array.isArray(userReel?.items) ? userReel.items : [];
        console.info(`[SMD IG Injected] Found ${items.length} active stories via GraphQL.`);
        return { items, status: items.length > 0 ? 'success' : 'empty' };
      }
      if (json.data && !json.errors?.length) {
        return { items: [], status: 'empty' };
      }
    } catch (e) {
      console.warn('[SMD IG Injected] Stories GraphQL query failed, attempting REST fallback:', e);
    }

    if (!scanIsCurrent(generation)) return { items: [], status: 'cancelled' };

    // 2. Fallback: REST reels_media (POST when session is available, then GET)
    try {
      const headers = {
        'X-IG-App-ID': session.appId,
        'X-ASBD-ID': session.asbdId,
        'X-Requested-With': 'XMLHttpRequest'
      };
      if (session.csrfToken) headers['X-CSRFToken'] = session.csrfToken;

      let res = null;
      if (session.userId) {
        try {
          const postHeaders = { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' };
          const body = new URLSearchParams();
          body.append('reel_ids', JSON.stringify([String(userId)]));
          res = await fetch('https://www.instagram.com/api/v1/feed/reels_media/', {
            method: 'POST',
            headers: postHeaders,
            body: body.toString(),
            credentials: 'include'
          });
        } catch (postErr) {}
      }

      if (!res || !res.ok) {
        const url = `https://www.instagram.com/api/v1/feed/reels_media/?reel_ids=${encodeURIComponent(userId)}`;
        res = await fetch(url, { headers, credentials: 'include' });
      }

      if (!scanIsCurrent(generation)) return { items: [], status: 'cancelled' };
      if (res && res.ok) {
        const json = await res.json();
        if (!scanIsCurrent(generation)) return { items: [], status: 'cancelled' };
        const reels = json.reels || (json.data && json.data.reels);
        const userReel = reels && (reels[userId] || reels[String(userId)]);
        if (userReel && Array.isArray(userReel.items)) {
          console.info(`[SMD IG Injected] Found ${userReel.items.length} active stories via REST.`);
          return { items: userReel.items, status: 'success' };
        }
        return { items: [], status: 'empty' };
      } else {
        return { items: [], status: 'network_failure' };
      }
    } catch (e) {
      if (!scanIsCurrent(generation)) return { items: [], status: 'cancelled' };
      console.warn('[SMD IG Injected] Error fetching stories via REST:', e);
      return { items: [], status: 'network_failure' };
    }
  }

  async function fetchHighlights(userId, onBatch = null, generation = undefined) {
    generation = generation ?? beginScan();
    if (!userId) {
      /** @type {any[] & { scanStatus?: string }} */
      const empty = [];
      empty.scanStatus = 'empty';
      return empty;
    }
    refreshSessionTokens();

    /** @type {any[] & { scanStatus?: string }} */
    const allHighlightItems = [];
    let hadFailure = false;
    try {
      // 1. Fetch highlight tray container via GraphQL
      const variables = { user_id: userId };
      const trayRes = await performGraphQLQuery(
        DOC_IDS.IG_ProfileStoryHighlightsTray,
        'PolarisProfileStoryHighlightsTrayContentQuery',
        variables
      );
      if (!scanIsCurrent(generation)) {
        allHighlightItems.scanStatus = 'cancelled';
        return allHighlightItems;
      }

      const highlightsData = trayRes.data?.highlights;
      const edges = highlightsData?.edges;
      if (!Array.isArray(edges) || (trayRes.errors?.length && (edges.length === 0 || edges.some(e => !e?.node?.id)))) {
        throw new Error('instagram_highlights_tray_failed');
      }

      if (!edges.length) {
        console.info('[SMD IG Injected] No highlight albums found.');
        return [];
      }

      console.info(`[SMD IG Injected] Found ${edges.length} highlight albums.`);

      const highlightIds = edges.map(e => e.node?.id).filter(Boolean);
      const titleFor = (hId) => {
        const matchingEdge = edges.find(e => e.node?.id === hId);
        return (matchingEdge?.node?.title) || 'Highlights';
      };

      // Match the three-reel window observed in PolarisStoriesV3HighlightsPageQuery.
      const BATCH_SIZE = 3;
      for (let i = 0; i < highlightIds.length; i += BATCH_SIZE) {
        if (!scanIsCurrent(generation)) break;
        const batchIds = highlightIds.slice(i, i + BATCH_SIZE);

        let reelsById = null;
        try {
          const result = await performGraphQLQuery(DOC_IDS.IG_StoriesHighlightsPage,
            'PolarisStoriesV3HighlightsPageQuery', {
              initial_reel_id: batchIds[0], reel_ids: batchIds, first: batchIds.length, last: 2,
              __relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider: true
            });
          const reelEdges = result.data?.xdt_api__v1__feed__reels_media__connection?.edges;
          if (Array.isArray(reelEdges)) {
            const candidate = Object.fromEntries(reelEdges.filter(edge => edge?.node?.id).map(edge => [edge.node.id, edge.node]));
            const hasBrokenItem = Boolean(result.errors?.length) && batchIds.some(id =>
              !Array.isArray(candidate[id]?.items) || candidate[id].items.some(it =>
                !it || (!(it.image_versions2?.candidates?.length) && !(it.video_versions?.length) && !it.display_url)
              )
            );
            if (!hasBrokenItem) {
              reelsById = candidate;
            }
          }
        } catch (err) {
          hadFailure = true;
          console.warn('[SMD IG Injected] Highlight GraphQL failed; trying reels_media.');
        }
        if (!scanIsCurrent(generation)) break;
        // Preserve compatibility with the older REST shape when GraphQL is unavailable.
        if (!reelsById || batchIds.some(id => !Array.isArray(reelsById[id]?.items))) {
          const headers = {
            'X-IG-App-ID': session.appId,
            'X-ASBD-ID': session.asbdId,
            'X-Requested-With': 'XMLHttpRequest'
          };
          if (session.csrfToken) headers['X-CSRFToken'] = session.csrfToken;

          let res = null;
          if (session.userId) {
            try {
              const postHeaders = { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' };
              const body = new URLSearchParams();
              body.append('reel_ids', JSON.stringify(batchIds));
              res = await fetch('https://www.instagram.com/api/v1/feed/reels_media/', {
                method: 'POST',
                headers: postHeaders,
                body: body.toString(),
                credentials: 'include'
              });
            } catch (err) {}
          }

          if (!res || !res.ok) {
            const url = `https://www.instagram.com/api/v1/feed/reels_media/?reel_ids=${encodeURIComponent(batchIds.join(','))}`;
            res = await fetch(url, { headers, credentials: 'include' });
          }

          if (res && res.ok) {
            const json = await res.json();
            reelsById = json.reels || (json.data && json.data.reels) || null;
          } else {
            hadFailure = true;
          }
        }
        if (!scanIsCurrent(generation)) break;
        if (!reelsById || batchIds.some(id => !Array.isArray(reelsById[id]?.items))) {
          throw new Error('instagram_highlights_media_failed');
        }

        if (reelsById && Object.keys(reelsById).length > 0 && scanIsCurrent(generation)) {
          const batchItems = [];
          for (const hId of batchIds) {
            const reel = reelsById[hId];
            if (!reel || !Array.isArray(reel.items)) continue;
            const highlightTitle = reel.title || titleFor(hId);
            for (const it of reel.items) {
              if (!scanIsCurrent(generation)) break;
              it._highlightTitle = highlightTitle;
              allHighlightItems.push(it);
              batchItems.push(it);
            }
          }
          if (typeof onBatch === 'function' && batchItems.length > 0) {
            onBatch(batchItems, allHighlightItems.length);
          }
        }
        await new Promise(r => setTimeout(r, 250));
        if (!scanIsCurrent(generation)) break;
      }
    } catch (e) {
      hadFailure = true;
    }

    allHighlightItems.scanStatus = !scanIsCurrent(generation)
      ? 'cancelled'
      : (hadFailure ? (allHighlightItems.length ? 'partial' : 'network_failure')
        : (allHighlightItems.length ? 'success' : 'empty'));
    return allHighlightItems;
  }

  // Communication listener with Content Script
  window.addEventListener('message', async (event) => {
    if (event.isTrusted === false || event.source !== window || !event.data || event.data.source !== 'SMD_CONTENT') return;
    const { type, requestId, payload } = event.data;
    // Lock and echo the session nonce back: the content script drops responses without it (F-14).
    const nonce = event.data.nonce;
    if (!nonce) return;
    if (!session.nonce) session.nonce = nonce;
    else if (nonce !== session.nonce) return;

    const targetOrigin = (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null')
      ? window.location.origin
      : '*';

    const reply = (res) => {
      window.postMessage({
        source: 'SMD_IG_INJECTED_RESPONSE',
        nonce,
        requestId,
        ...res
      }, targetOrigin);
    };

    const postBatch = (source, payloadData) => {
      window.postMessage({ source, nonce, payload: { ...payloadData, requestId, generation: payload?.generation } }, targetOrigin);
    };

    switch (type) {
      case 'PING': {
        reply({ success: true });
        break;
      }
      case 'FETCH_IG_PROFILE': {
        try {
          const generation = beginScan(payload?.generation);
          const profile = await fetchProfile(payload?.username, generation);
          reply({ success: true, payload: { profile } });
        } catch (error) {
          reply({ success: false, status: 'network_failure', error: error?.message || 'instagram_profile_failed' });
        }
        break;
      }
      case 'FETCH_IG_POSTS': {
        try {
          const generation = beginScan(payload?.generation);
          const nodes = await fetchAllPosts(payload?.username, payload?.maxCount || 5000, (batch) => {
            postBatch('SMD_IG_BATCH_POSTS', { nodes: batch });
          }, generation);
          const status = nodes.scanStatus || (nodes.length ? 'success' : 'empty');
          reply({ success: status === 'success', status, payload: { nodes } });
        } catch (error) {
          reply({ success: false, status: 'network_failure', error: error?.message || 'instagram_posts_failed' });
        }
        break;
      }
      case 'FETCH_IG_STORIES': {
        try {
          const generation = beginScan(payload?.generation);
          const result = await fetchStories(payload?.userId, generation);
          reply({ success: result.status === 'success', status: result.status, payload: { items: result.items } });
        } catch (error) {
          reply({ success: false, status: 'network_failure', error: error?.message || 'instagram_stories_failed' });
        }
        break;
      }
      case 'FETCH_IG_HIGHLIGHTS': {
        try {
          const generation = beginScan(payload?.generation);
          const items = await fetchHighlights(payload?.userId, (batch) => {
            postBatch('SMD_IG_BATCH_HIGHLIGHTS', { items: batch });
          }, generation);
          const status = items.scanStatus || (items.length ? 'success' : 'empty');
          reply({ success: status === 'success', status, payload: { items } });
        } catch (error) {
          reply({ success: false, status: 'network_failure', error: error?.message || 'instagram_highlights_failed' });
        }
        break;
      }
      case 'CANCEL_SCAN': {
        isScanCancelled = true;
        scanGeneration++;
        reply({ success: true, status: 'cancelled' });
        break;
      }
      default:
        break;
    }
  });

  // Intercept SPA navigation in Main World to notify Content Script (cancellation is gated by target change)
  try {
    const origPush = history.pushState.bind(history);
    const origReplace = history.replaceState.bind(history);
    const navOrigin = () => (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null')
      ? window.location.origin
      : '*';
    history.pushState = function (...args) {
      const r = origPush.apply(this, args);
      try {
        if (session.nonce) {
          window.postMessage({ source: 'SMD_IG_NAVIGATION_CHANGED', nonce: session.nonce, url: window.location.href }, navOrigin());
        }
      } catch (e) {}
      return r;
    };
    history.replaceState = function (...args) {
      const r = origReplace.apply(this, args);
      try {
        if (session.nonce) {
          window.postMessage({ source: 'SMD_IG_NAVIGATION_CHANGED', nonce: session.nonce, url: window.location.href }, navOrigin());
        }
      } catch (e) {}
      return r;
    };
  } catch (e) {}
})();

