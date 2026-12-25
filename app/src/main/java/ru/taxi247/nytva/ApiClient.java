package ru.taxi247.nytva;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class ApiClient {
    public interface Callback { void done(int status, JSONObject body, String error); }
    private static final ExecutorService IO = Executors.newFixedThreadPool(3);
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private final Context context;

    public ApiClient(Context context) { this.context = context.getApplicationContext(); }

    public String baseUrl() {
        return prefs().getString("api_url", "").trim().replaceAll("/+$", "");
    }
    public String token() { return prefs().getString("api_token", "").trim(); }
    public void save(String url, String token) {
        prefs().edit().putString("api_url", url.trim().replaceAll("/+$", ""))
            .putString("api_token", token.trim()).apply();
    }
    private SharedPreferences prefs() {
        return context.getSharedPreferences("taxi_api", Context.MODE_PRIVATE);
    }
    public void request(String method, String path, JSONObject data, Callback callback) {
        final String base = baseUrl();
        final String bearer = token();
        IO.execute(() -> {
            HttpURLConnection connection = null;
            int status = 0;
            JSONObject result = new JSONObject();
            String error = null;
            try {
                if (base.isEmpty() || !(base.startsWith("https://") || base.startsWith("http://10.0.2.2"))) {
                    throw new IllegalStateException("Укажите HTTPS-адрес API в настройках подключения.");
                }
                connection = (HttpURLConnection) new URL(base + path).openConnection();
                connection.setRequestMethod(method);
                connection.setConnectTimeout(10000);
                connection.setReadTimeout(15000);
                connection.setRequestProperty("Accept", "application/json");
                if (!bearer.isEmpty()) connection.setRequestProperty("Authorization", "Bearer " + bearer);
                if (data != null) {
                    connection.setDoOutput(true);
                    connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                    try (OutputStream out = connection.getOutputStream()) {
                        out.write(data.toString().getBytes(StandardCharsets.UTF_8));
                    }
                }
                status = connection.getResponseCode();
                InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
                if (stream != null) {
                    StringBuilder text = new StringBuilder();
                    try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = reader.readLine()) != null) text.append(line);
                    }
                    if (text.length() > 0) result = new JSONObject(text.toString());
                }
                if (status < 200 || status >= 300) error = result.optString("error", "HTTP " + status);
            } catch (Exception ex) {
                error = ex.getMessage() == null ? ex.getClass().getSimpleName() : ex.getMessage();
            } finally {
                if (connection != null) connection.disconnect();
            }
            final int s = status;
            final JSONObject b = result;
            final String e = error;
            MAIN.post(() -> callback.done(s, b, e));
        });
    }
}
