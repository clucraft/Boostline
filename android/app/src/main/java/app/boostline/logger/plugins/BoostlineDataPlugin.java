package app.boostline.logger.plugins;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONException;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import android.app.Activity;
import android.content.Intent;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.net.Uri;
import androidx.activity.result.ActivityResult;

/**
 * BMW DME data import: downloads bmw-unified-db (bmw.sqlite.gz, ~130 MB),
 * unpacks it to a temporary SQLite file (~700 MB) and answers read-only queries
 * from the shared import code (src/core/bmwdata/importDb.ts). JS side: src/mobile/api.ts.
 */
@CapacitorPlugin(name = "BoostlineData")
public class BoostlineDataPlugin extends Plugin {

    private static final int REQUEST_CODE_PICK_FILE = 1001;

    // Database work happens on this executor only.
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private SQLiteDatabase db = null;
    private final List<File> tempFiles = new ArrayList<>();
    private PluginCall pendingPickCall = null;
    private long lastProgress = 0;

    // MARK: - Plugin Methods

    @PluginMethod
    public void openDownloaded(PluginCall call) {
        String urlString = call.getString("url");
        if (urlString == null) {
            call.reject("url is required");
            return;
        }
        String expectedSha = call.getString("sha256");

        executor.execute(() -> {
            try {
                URL url = new URL(urlString);
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                conn.setRequestProperty("User-Agent", "Boostline/1.0");
                conn.setInstanceFollowRedirects(true);
                int totalSize = conn.getContentLength();
                long contentLength = conn.getContentLengthLong();
                int expectedContentLength = totalSize > 0 ? totalSize : (int) contentLength;

                File tempGz = new File(getContext().getCacheDir(), "boostline-bmwdb-" + UUID.randomUUID() + ".sqlite.gz");
                try (FileOutputStream fos = new FileOutputStream(tempGz)) {
                    try (java.io.InputStream is = conn.getInputStream()) {
                        byte[] buffer = new byte[8192];
                        int read;
                        long totalRead = 0;
                        while ((read = is.read(buffer)) != -1) {
                            fos.write(buffer, 0, read);
                            totalRead += read;
                            // Report progress every ~1 MB or on last byte
                            if (expectedContentLength > 0 && (totalRead - lastProgress >= (1 << 20) || totalRead == expectedContentLength)) {
                                lastProgress = totalRead;
                                notifyProgress("download", totalRead, expectedContentLength);
                            }
                        }
                    }
                }
                conn.disconnect();

                // Check SHA-256 if provided
                if (expectedSha != null && !expectedSha.isEmpty()) {
                    notifyProgress("verify", 0, 0);
                    String actualSha = sha256Hex(tempGz);
                    if (!expectedSha.equalsIgnoreCase(actualSha)) {
                        tempGz.delete();
                        call.reject("Checksum mismatch: the download is corrupt, try again");
                        return;
                    }
                }

                notifyProgress("unpack", 0, 0);

                // Unpack if gzip
                File sqliteFile = tempGz;
                if (isGzip(tempGz)) {
                    File sqliteOut = new File(getContext().getCacheDir(), "boostline-bmwdb-" + UUID.randomUUID() + ".sqlite");
                    gunzip(tempGz, sqliteOut);
                    sqliteFile = sqliteOut;
                    tempFiles.add(sqliteOut);
                }
                tempFiles.add(sqliteFile);

                // Open the database
                closeDatabaseQuietly();
                db = SQLiteDatabase.openDatabase(sqliteFile.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
                call.resolve();

            } catch (Exception e) {
                cleanUp();
                call.reject("Download failed: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void openPicked(PluginCall call) {
        // Must be called from UI thread (from JS click handler)
        Intent pickIntent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        pickIntent.addCategory(Intent.CATEGORY_OPENABLE);
        pickIntent.setType("*/*");
        pickIntent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
            "application/octet-stream",
            "application/gzip",
            "application/x-gzip",
            "application/x-sqlite3"
        });
        pendingPickCall = call;
        startActivityForResult(call, pickIntent, "pickResult");
    }

    @ActivityCallback
    private void pickResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            if (pendingPickCall != null) {
                // User cancelled — no call available
                JSObject resultObj = new JSObject();
                resultObj.put("opened", false);
                pendingPickCall.resolve(resultObj);
                pendingPickCall = null;
            }
            return;
        }

        if (result == null || result.getResultCode() != Activity.RESULT_OK) {
            JSObject resultObj = new JSObject();
            resultObj.put("opened", false);
            call.resolve(resultObj);
            return;
        }

        Uri uri = result.getData() != null ? result.getData().getData() : null;
        if (uri == null) {
            JSObject resultObj = new JSObject();
            resultObj.put("opened", false);
            call.resolve(resultObj);
            return;
        }

        executor.execute(() -> {
            try {
                // Copy the picked file to a temp location
                File tempFile = new File(getContext().getCacheDir(), "boostline-picked-" + UUID.randomUUID());
                try (java.io.InputStream is = getContext().getContentResolver().openInputStream(uri);
                     FileOutputStream fos = new FileOutputStream(tempFile)) {
                    byte[] buffer = new byte[8192];
                    int read;
                    while ((read = is.read(buffer)) != -1) {
                        fos.write(buffer, 0, read);
                    }
                }

                // Unpack if gzip
                File sqliteFile = tempFile;
                if (isGzip(tempFile)) {
                    File sqliteOut = new File(getContext().getCacheDir(), "boostline-picked-sqlite-" + UUID.randomUUID());
                    gunzip(tempFile, sqliteOut);
                    sqliteFile = sqliteOut;
                    tempFiles.add(sqliteOut);
                }
                tempFiles.add(sqliteFile);

                // Open the database
                closeDatabaseQuietly();
                db = SQLiteDatabase.openDatabase(sqliteFile.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);

                String name = tempFile.getName();
                JSObject pickResult = new JSObject();
                pickResult.put("opened", true);
                pickResult.put("name", name);
                call.resolve(pickResult);

            } catch (Exception e) {
                cleanUp();
                call.reject(e.getMessage());
            }
        });
    }

    @PluginMethod
    public void query(PluginCall call) {
        String sql = call.getString("sql");
        if (sql == null) {
            call.reject("sql is required");
            return;
        }
        List<Object> params;
        try {
            params = call.getArray("params") != null ? call.getArray("params").toList() : new ArrayList<>();
        } catch (JSONException e) {
            call.reject("Invalid params array");
            return;
        }

        executor.execute(() -> {
            try {
                String[] paramArray = new String[params.size()];
                for (int i = 0; i < params.size(); i++) {
                    Object p = params.get(i);
                    if (p instanceof Number) {
                        paramArray[i] = String.valueOf(p);
                    } else if (p == null) {
                        paramArray[i] = null;
                    } else {
                        paramArray[i] = p.toString();
                    }
                }

                Cursor cursor = db.rawQuery(sql, paramArray);
                List<String> columns = new ArrayList<>();
                String[] colNames = cursor.getColumnNames();
                for (String col : colNames) {
                    columns.add(col);
                }

                JSArray rowsArray = new JSArray();
                while (cursor.moveToNext()) {
                    JSArray row = new JSArray();
                    for (int i = 0; i < colNames.length; i++) {
                        switch (cursor.getType(i)) {
                            case Cursor.FIELD_TYPE_NULL:
                                row.put(null);
                                break;
                            case Cursor.FIELD_TYPE_INTEGER:
                                row.put(cursor.getLong(i));
                                break;
                            case Cursor.FIELD_TYPE_FLOAT:
                                row.put(cursor.getDouble(i));
                                break;
                            default:
                                row.put(cursor.getString(i));
                                break;
                        }
                    }
                    rowsArray.put(row);
                }
                cursor.close();

                JSObject result = new JSObject();
                result.put("columns", new JSArray(columns));
                result.put("rows", rowsArray);
                call.resolve(result);

            } catch (Exception e) {
                call.reject(e.getMessage());
            }
        });
    }

    @PluginMethod
    public void close(PluginCall call) {
        executor.execute(() -> {
            try {
                cleanUp();
                call.resolve();
            } catch (Exception e) {
                call.reject(e.getMessage());
            }
        });
    }

    // MARK: - Helpers

    private void notifyProgress(String phase, long received, long total) {
        JSObject data = new JSObject();
        data.put("phase", phase);
        if (received > 0) data.put("received", received);
        if (total > 0) data.put("total", total);
        notifyListeners("progress", data);
    }

    private void cleanUp() {
        closeDatabaseQuietly();
        for (File f : tempFiles) {
            try { f.delete(); } catch (Exception ignored) {}
        }
        tempFiles.clear();
    }

    private void closeDatabaseQuietly() {
        if (db != null && db.isOpen()) {
            try { db.close(); } catch (Exception ignored) {}
        }
        db = null;
    }

    /** Check if a file starts with gzip magic bytes (0x1f 0x8b). */
    private static boolean isGzip(File file) throws IOException {
        try (FileInputStream fis = new FileInputStream(file)) {
            byte[] header = new byte[2];
            if (fis.read(header) != 2) return false;
            return header[0] == 0x1f && header[1] == (byte) 0x8b;
        }
    }

    /** Compute SHA-256 hex digest of a file. */
    private static String sha256Hex(File file) throws IOException, NoSuchAlgorithmException {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] buffer = new byte[8192];
        try (FileInputStream fis = new FileInputStream(file)) {
            int read;
            while ((read = fis.read(buffer)) != -1) {
                digest.update(buffer, 0, read);
            }
        }
        byte[] hash = digest.digest();
        StringBuilder sb = new StringBuilder();
        for (byte b : hash) {
            sb.append(String.format("%02x", b));
        }
        return sb.toString();
    }

    /** Decompress a gzip file to a destination file. */
    private static void gunzip(File source, File destination) throws IOException {
        java.util.zip.GZIPInputStream gzis = new java.util.zip.GZIPInputStream(new FileInputStream(source));
        try (java.io.OutputStream fos = new FileOutputStream(destination)) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = gzis.read(buffer)) != -1) {
                fos.write(buffer, 0, read);
            }
        }
        gzis.close();
    }
}
