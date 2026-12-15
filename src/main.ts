function main(): void {
    const startMs = Date.now();
    const deadlineMs = startMs + RUN_BUDGET_MS;
    Logger.log(`実行開始: フィード ${FEEDS.length} 件、時間予算 ${RUN_BUDGET_MS / 1000} 秒`);

    // 全フィードを並列に取得する。一括取得が例外で失敗した場合はフィード単位の取得へ切り替える。
    const contents = fetchAllFeeds(startMs);

    for (const feed of FEEDS) {
        if (Date.now() > deadlineMs) {
            Logger.log(`時間予算を使い切ったため、フィード [${feed.url}] 以降の処理を次回実行へ繰り越します。経過 ${Date.now() - startMs} ms`);
            break;
        }
        const content = contents[feed.id];
        if (content === undefined) {
            continue; // 取得に失敗したフィードは取得側で記録済みのため、今回はスキップする
        }
        try {
            checkRssFeed(feed, content, deadlineMs);
        } catch (error: any) {
            Logger.log(`フィード [${feed.url}] の処理中に例外が発生しました: ${error.message}`);
        }
    }
    Logger.log(`実行終了: 経過 ${Date.now() - startMs} ms`);
}

// 全フィードの本文を取得する。HTTP エラーのフィードは対象から外し、理由を記録する。
function fetchAllFeeds(startMs: number): { [feedId: string]: string } {
    const contents: { [feedId: string]: string } = {};
    try {
        const requests = FEEDS.map(feed => ({ url: feed.url, muteHttpExceptions: true }));
        const responses = UrlFetchApp.fetchAll(requests);
        for (let i = 0; i < FEEDS.length; i++) {
            const feed = FEEDS[i];
            const code = responses[i].getResponseCode();
            Logger.log(`フィード [${feed.id}] 取得完了: HTTP ${code}、経過 ${Date.now() - startMs} ms`);
            if (code === 200) {
                contents[feed.id] = responses[i].getContentText();
            } else {
                Logger.log(`フィード [${feed.id}] は HTTP ${code} のため今回はスキップします。`);
            }
        }
        return contents;
    } catch (error: any) {
        Logger.log(`一括取得で例外が発生したため、フィード単位の取得へ切り替えます: ${error.message}`);
    }

    for (const feed of FEEDS) {
        try {
            const response = UrlFetchApp.fetch(feed.url, { muteHttpExceptions: true });
            const code = response.getResponseCode();
            Logger.log(`フィード [${feed.id}] 取得完了: HTTP ${code}、経過 ${Date.now() - startMs} ms`);
            if (code === 200) {
                contents[feed.id] = response.getContentText();
            } else {
                Logger.log(`フィード [${feed.id}] は HTTP ${code} のため今回はスキップします。`);
            }
        } catch (error: any) {
            Logger.log(`フィード [${feed.id}] の取得で例外が発生しました: ${error.message}`);
        }
    }
    return contents;
}

function checkRssFeed(feed: FeedConfig, contentText: string, deadlineMs: number): void {
    const historyManager = new FeedHistoryManager(feed.id, feed.url);

    // 取得済みの XML を解析する
    const feedItems = parseFeed(contentText);

    // 履歴管理の初期化（マイグレーションおよび新規フィード対応）
    historyManager.initialize(feedItems);

    // 新規フィードの場合は初回の重複送信を防ぐためにここで終了する
    if (historyManager.isNewFeed()) {
        return;
    }

    const unprocessedItems: FeedItem[] = [];

    for (const item of feedItems) {
        if (!item.guid) {
            Logger.log(`警告: アイテムに識別子(guidまたはlink)が存在しないため、スキップします。`);
            continue;
        }

        // 過去50件の GUID に含まれていなければ新しい配信とみなす
        if (!historyManager.isProcessed(item.guid)) {
            unprocessedItems.push(item);
        }
    }

    // 新しい配信がない場合は return
    if (unprocessedItems.length < 1) return;

    // 配列の要素の順番を破壊的に反転 (古い item から読み込まれるようにするため)
    unprocessedItems.reverse();

    for (const item of unprocessedItems) {
        // 時間予算を使い切った場合は、残りを次回実行へ繰り越して正常に終了する
        if (Date.now() > deadlineMs) {
            Logger.log(`時間予算を使い切ったため、フィード [${feed.url}] の残りのアイテムを次回実行へ繰り越します。`);
            break;
        }
        if (!item.link) {
            Logger.log(`警告: 送信先URLが空のため、送信をスキップします。GUID: ${item.guid}`);
            // スキップしたアイテムも既読リストに加える
            historyManager.addGuid(item.guid);
            historyManager.save();
            continue;
        }
        Logger.log(item.link);
        const success = sendDiscord(feed.webhookUrl, item.link);

        if (success) {
            // 送信完了後にそのアイテムの GUID を追加して保存
            historyManager.addGuid(item.guid);
            historyManager.save();
        } else {
            // 送信失敗時は以降のアイテム処理を中断し、次回実行時に再試行する
            Logger.log(`警告: 送信に失敗したため、フィード [${feed.url}] の以降の処理を中断します。`);
            break;
        }

        // Discord レート制限対策のため待機
        Utilities.sleep(RETRY_DELAY_MS);
    }
}
