import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.LocalDate;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Minimal Employee + Attendance + Leave REST server (in-memory).
 * Endpoints:
 *  GET  /api/employees
 *  POST /api/employees                  body: {name,department,joiningDate(dd-MM-yyyy)} -> 201
 *  DELETE /api/employees?id=ID
 *  PUT /api/employees?id=ID             body: {name,department,joiningDate}
 *
 *  GET  /api/attendance?employeeId=ID   -> [{date}]
 *  POST /api/attendance                 body: {employeeId, date(dd-MM-yyyy)} (unique per-day)
 *
 *  GET  /api/leaves                     -> list all recent leaves (admin)
 *  GET  /api/leaves?employeeId=ID       -> employee leaves
 *  POST /api/leaves                     body: {employeeId,type,from,to,reason}  (status=PENDING)
 *  POST /api/leaves/decision            body: {leaveId, status: APPROVED|REJECTED}
 *
 *  GET  /api/report                     -> { totals, departments, today }
 *
 * Also serves static files for convenience:
 *   / , /index.html , /script.js , /style.css   (from working dir)
 */
public class EmployeeServer {

    // ==== Config / Port ====
    static int choosePort(int fallback) {
        String env = System.getenv("PORT");
        String prop = System.getProperty("port");
        try {
            if (env != null && !env.isBlank()) return Integer.parseInt(env.trim());
            if (prop != null && !prop.isBlank()) return Integer.parseInt(prop.trim());
        } catch (NumberFormatException ignored) {}
        return fallback;
    }

    // ==== Models ====
    static record Employee(int id, String name, String department, String joiningDate) {}

    static record Attendance(int employeeId, String date) {} // date: dd-MM-yyyy

    static class Leave {
        final int id;
        final int employeeId;
        String type;    // PAID|SICK|UNPAID|WFH|HALF
        String from;    // dd-MM-yyyy
        String to;      // dd-MM-yyyy
        String reason;  // optional
        String status;  // PENDING|APPROVED|REJECTED

        Leave(int id, int employeeId, String type, String from, String to, String reason) {
            this.id = id; this.employeeId = employeeId; this.type = type;
            this.from = from; this.to = to; this.reason = reason;
            this.status = "PENDING";
        }

        Map<String,Object> toMap() {
            Map<String,Object> m = new LinkedHashMap<>();
            m.put("id", id);
            m.put("employeeId", employeeId);
            m.put("type", type);
            m.put("from", from);
            m.put("to", to);
            m.put("reason", reason);
            m.put("status", status);
            return m;
        }
    }

    // ==== Storage (thread-safe) ====
    static final AtomicInteger EMP_ID = new AtomicInteger(1);
    static final AtomicInteger LEAVE_ID = new AtomicInteger(1);

    static final Map<Integer, Employee> EMPLOYEES = new ConcurrentHashMap<>();
    static final Map<Integer, Set<String>> ATTENDANCE = new ConcurrentHashMap<>(); // empId -> set of dates
    static final Map<Integer, Leave> LEAVES = new ConcurrentHashMap<>();           // leaveId -> Leave

    // ==== Helpers ====
    static final DateTimeFormatter DMY = DateTimeFormatter.ofPattern("dd-MM-yyyy");

    static boolean isValidDMY(String s) {
        try { LocalDate.parse(s, DMY); return true; } catch (Exception e) { return false; }
    }

    static Map<String, String> queryParams(String rawQuery) {
        Map<String, String> map = new HashMap<>();
        if (rawQuery == null || rawQuery.isBlank()) return map;
        for (String pair : rawQuery.split("&")) {
            int i = pair.indexOf('=');
            String k = i >= 0 ? pair.substring(0, i) : pair;
            String v = i >= 0 ? pair.substring(i + 1) : "";
            map.put(urlDecode(k), urlDecode(v));
        }
        return map;
    }

    static String urlDecode(String s) {
        return URLDecoder.decode(s, StandardCharsets.UTF_8);
    }

    static String readBody(HttpExchange ex) throws IOException {
        try (InputStream in = ex.getRequestBody()) {
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        }
    }

    // Tiny JSON helpers (sufficient for our simple payloads)
    static Map<String, String> parseJsonObj(String body) {
        // Expects a flat JSON object with simple string/number values, e.g. {"a":"b","x":1}
        Map<String, String> m = new HashMap<>();
        if (body == null || body.isBlank()) return m;
        String t = body.trim();
        if (t.startsWith("{") && t.endsWith("}")) t = t.substring(1, t.length() - 1);
        // split on commas not inside quotes (simple heuristic: our payloads don't contain nested objects/arrays)
        int i = 0; boolean inQ = false; StringBuilder token = new StringBuilder();
        List<String> parts = new ArrayList<>();
        while (i < t.length()) {
            char c = t.charAt(i);
            if (c == '"') inQ = !inQ;
            if (c == ',' && !inQ) { parts.add(token.toString()); token.setLength(0); }
            else token.append(c);
            i++;
        }
        if (token.length() > 0) parts.add(token.toString());

        for (String part : parts) {
            int j = part.indexOf(':');
            if (j < 0) continue;
            String k = strip(part.substring(0, j));
            String v = strip(part.substring(j + 1));
            k = unquote(k);
            v = unquote(v);
            m.put(k, v);
        }
        return m;
    }

    static String strip(String s) { return s == null ? "" : s.trim(); }
    static String unquote(String s) {
        s = strip(s);
        if (s.startsWith("\"") && s.endsWith("\"") && s.length() >= 2) {
            s = s.substring(1, s.length() - 1);
        }
        return s;
    }

    static String json(Object o) {
        if (o == null) return "null";
        if (o instanceof String s) return '"' + escape(s) + '"';
        if (o instanceof Number || o instanceof Boolean) return String.valueOf(o);
        if (o instanceof Map<?, ?> map) {
            StringBuilder sb = new StringBuilder("{");
            boolean first = true;
            for (var e : map.entrySet()) {
                if (!first) sb.append(',');
                first = false;
                sb.append(json(String.valueOf(e.getKey()))).append(':').append(json(e.getValue()));
            }
            return sb.append('}').toString();
        }
        if (o instanceof Collection<?> col) {
            StringBuilder sb = new StringBuilder("[");
            boolean first = true;
            for (var it : col) {
                if (!first) sb.append(',');
                first = false;
                sb.append(json(it));
            }
            return sb.append(']').toString();
        }
        if (o instanceof Employee e) {
            Map<String,Object> m = new LinkedHashMap<>();
            m.put("id", e.id());
            m.put("name", e.name());
            m.put("department", e.department());
            m.put("joiningDate", e.joiningDate());
            return json(m);
        }
        if (o instanceof Attendance a) {
            Map<String,Object> m = new LinkedHashMap<>();
            m.put("employeeId", a.employeeId());
            m.put("date", a.date());
            return json(m);
        }
        if (o instanceof Leave L) return json(L.toMap());

        // fallback to string
        return json(String.valueOf(o));
    }

    static String escape(String s) {
        return s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", "\\r");
    }

    static void jsonResponse(HttpExchange ex, int status, Object payload) throws IOException {
        byte[] bytes = json(payload).getBytes(StandardCharsets.UTF_8);
        Headers h = ex.getResponseHeaders();
        h.set("Content-Type", "application/json; charset=utf-8");
        h.set("Access-Control-Allow-Origin", "*");
        h.set("Access-Control-Allow-Headers", "Content-Type");
        h.set("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = ex.getResponseBody()) { os.write(bytes); }
    }

    static void textResponse(HttpExchange ex, int status, String text, String contentType) throws IOException {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        Headers h = ex.getResponseHeaders();
        h.set("Content-Type", contentType + "; charset=utf-8");
        h.set("Access-Control-Allow-Origin", "*");
        h.set("Access-Control-Allow-Headers", "Content-Type");
        h.set("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = ex.getResponseBody()) { os.write(bytes); }
    }

    static void noContent(HttpExchange ex) throws IOException {
        Headers h = ex.getResponseHeaders();
        h.set("Access-Control-Allow-Origin", "*");
        h.set("Access-Control-Allow-Headers", "Content-Type");
        h.set("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
        ex.sendResponseHeaders(204, -1);
        ex.close();
    }

    static void optionsCORS(HttpExchange ex) throws IOException {
        noContent(ex);
    }

    // ==== Handlers ====
    static class EmployeesHandler implements HttpHandler {
        @Override public void handle(HttpExchange ex) throws IOException {
            String method = ex.getRequestMethod();
            if ("OPTIONS".equalsIgnoreCase(method)) { optionsCORS(ex); return; }

            Map<String,String> q = queryParams(ex.getRequestURI().getRawQuery());

            switch (method) {
                case "GET" -> {
                    List<Employee> list = new ArrayList<>(EMPLOYEES.values());
                    list.sort(Comparator.comparingInt(Employee::id));
                    jsonResponse(ex, 200, list);
                }
                case "POST" -> {
                    Map<String,String> b = parseJsonObj(readBody(ex));
                    String name = b.getOrDefault("name", "").trim();
                    String dept = b.getOrDefault("department", "").trim();
                    String join = b.getOrDefault("joiningDate", "").trim();
                    if (name.length()<2 || dept.length()<2 || !isValidDMY(join)) {
                        textResponse(ex, 400, "Invalid payload", "text/plain");
                        return;
                    }
                    int id = EMP_ID.getAndIncrement();
                    Employee e = new Employee(id, name, dept, join);
                    EMPLOYEES.put(id, e);
                    jsonResponse(ex, 201, e);
                }
                case "DELETE" -> {
                    String idStr = q.get("id");
                    if (idStr == null) { textResponse(ex, 400, "Missing id", "text/plain"); return; }
                    int id = Integer.parseInt(idStr);
                    EMPLOYEES.remove(id);
                    ATTENDANCE.remove(id);
                    // remove that employee's leaves
                    LEAVES.values().removeIf(L -> L.employeeId == id);
                    noContent(ex);
                }
                case "PUT" -> { // edit
                    String idStr = q.get("id");
                    if (idStr == null) { textResponse(ex, 400, "Missing id", "text/plain"); return; }
                    int id = Integer.parseInt(idStr);
                    Employee old = EMPLOYEES.get(id);
                    if (old == null) { textResponse(ex, 404, "Not found", "text/plain"); return; }
                    Map<String,String> b = parseJsonObj(readBody(ex));
                    String name = b.getOrDefault("name", old.name()).trim();
                    String dept = b.getOrDefault("department", old.department()).trim();
                    String join = b.getOrDefault("joiningDate", old.joiningDate()).trim();
                    if (name.length()<2 || dept.length()<2 || !isValidDMY(join)) {
                        textResponse(ex, 400, "Invalid payload", "text/plain"); return;
                    }
                    Employee e = new Employee(id, name, dept, join);
                    EMPLOYEES.put(id, e);
                    jsonResponse(ex, 200, e);
                }
                default -> textResponse(ex, 405, "Method Not Allowed", "text/plain");
            }
        }
    }

    static class AttendanceHandler implements HttpHandler {
        @Override public void handle(HttpExchange ex) throws IOException {
            String method = ex.getRequestMethod();
            if ("OPTIONS".equalsIgnoreCase(method)) { optionsCORS(ex); return; }

            Map<String,String> q = queryParams(ex.getRequestURI().getRawQuery());
            switch (method) {
                case "GET" -> {
                    String idStr = q.get("employeeId");
                    if (idStr == null) { textResponse(ex, 400, "Missing employeeId", "text/plain"); return; }
                    int id = Integer.parseInt(idStr);
                    Set<String> dates = ATTENDANCE.getOrDefault(id, Collections.emptySet());
                    List<Map<String,Object>> out = new ArrayList<>();
                    dates.stream().sorted().forEach(d -> {
                        Map<String,Object> m = new LinkedHashMap<>();
                        m.put("employeeId", id); m.put("date", d);
                        out.add(m);
                    });
                    jsonResponse(ex, 200, out);
                }
                case "POST" -> {
                    Map<String,String> b = parseJsonObj(readBody(ex));
                    String empStr = b.get("employeeId");
                    String date = b.get("date");
                    if (empStr == null || date == null || !isValidDMY(date)) {
                        textResponse(ex, 400, "Invalid payload", "text/plain"); return;
                    }
                    int id = Integer.parseInt(empStr);
                    if (!EMPLOYEES.containsKey(id)) { textResponse(ex, 404, "Employee not found", "text/plain"); return; }
                    // unique per day per employee
                    ATTENDANCE.computeIfAbsent(id, k -> Collections.synchronizedSet(new HashSet<>()));
                    Set<String> s = ATTENDANCE.get(id);
                    if (!s.add(date)) { textResponse(ex, 409, "Duplicate attendance", "text/plain"); return; }
                    jsonResponse(ex, 201, Map.of("employeeId", id, "date", date));
                }
                default -> textResponse(ex, 405, "Method Not Allowed", "text/plain");
            }
        }
    }

    static class LeavesHandler implements HttpHandler {
        @Override public void handle(HttpExchange ex) throws IOException {
            String method = ex.getRequestMethod();
            if ("OPTIONS".equalsIgnoreCase(method)) { optionsCORS(ex); return; }

            Map<String,String> q = queryParams(ex.getRequestURI().getRawQuery());

            switch (method) {
                case "GET" -> {
                    String emp = q.get("employeeId");
                    List<Map<String,Object>> list = new ArrayList<>();
                    if (emp != null) {
                        int empId = Integer.parseInt(emp);
                        LEAVES.values().stream()
                                .filter(L -> L.employeeId == empId)
                                .sorted(Comparator.comparingInt(L -> L.id))
                                .forEach(L -> list.add(L.toMap()));
                    } else {
                        LEAVES.values().stream()
                                .sorted(Comparator.comparingInt(L -> L.id))
                                .forEach(L -> list.add(L.toMap()));
                    }
                    jsonResponse(ex, 200, list);
                }
                case "POST" -> {
                    String path = ex.getRequestURI().getPath();
                    if (path.endsWith("/decision")) {
                        Map<String,String> b = parseJsonObj(readBody(ex));
                        String idStr = b.get("leaveId");
                        String status = b.get("status");
                        if (idStr == null || status == null) { textResponse(ex, 400, "Missing fields", "text/plain"); return; }
                        status = status.toUpperCase(Locale.ROOT);
                        if (!status.equals("APPROVED") && !status.equals("REJECTED")) {
                            textResponse(ex, 400, "Invalid status", "text/plain"); return;
                        }
                        int lid = Integer.parseInt(idStr);
                        Leave L = LEAVES.get(lid);
                        if (L == null) { textResponse(ex, 404, "Leave not found", "text/plain"); return; }
                        L.status = status;
                        jsonResponse(ex, 200, L.toMap());
                    } else {
                        Map<String,String> b = parseJsonObj(readBody(ex));
                        String empStr = b.get("employeeId");
                        String type = b.getOrDefault("type", "").trim().toUpperCase(Locale.ROOT);
                        String from = b.get("from"), to = b.get("to");
                        String reason = b.getOrDefault("reason", "");
                        if (empStr == null || type.isEmpty() || from == null || to == null ||
                                !isValidDMY(from) || !isValidDMY(to)) {
                            textResponse(ex, 400, "Invalid payload", "text/plain"); return;
                        }
                        int empId = Integer.parseInt(empStr);
                        if (!EMPLOYEES.containsKey(empId)) { textResponse(ex, 404, "Employee not found", "text/plain"); return; }
                        // allowed types
                        Set<String> allowed = Set.of("PAID","SICK","UNPAID","WFH","HALF");
                        if (!allowed.contains(type)) { textResponse(ex, 400, "Invalid leave type", "text/plain"); return; }
                        int id = LEAVE_ID.getAndIncrement();
                        Leave L = new Leave(id, empId, type, from, to, reason);
                        LEAVES.put(id, L);
                        jsonResponse(ex, 201, L.toMap());
                    }
                }
                default -> textResponse(ex, 405, "Method Not Allowed", "text/plain");
            }
        }
    }

    static class ReportHandler implements HttpHandler {
        @Override public void handle(HttpExchange ex) throws IOException {
            if ("OPTIONS".equalsIgnoreCase(ex.getRequestMethod())) { optionsCORS(ex); return; }

            // Simple aggregation:
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("totals", Map.of(
                    "employees", EMPLOYEES.size(),
                    "attendanceRecords", ATTENDANCE.values().stream().mapToInt(Set::size).sum(),
                    "leaves", LEAVES.size()
            ));

            // department counts
            Map<String, Integer> deptCounts = new TreeMap<>();
            for (Employee e : EMPLOYEES.values()) {
                deptCounts.merge(e.department(), 1, Integer::sum);
            }
            out.put("departments", deptCounts);

            // today present list
            String today = LocalDate.now().format(DMY);
            List<Integer> todayPresent = new ArrayList<>();
            ATTENDANCE.forEach((empId, dates) -> { if (dates.contains(today)) todayPresent.add(empId); });
            Collections.sort(todayPresent);
            out.put("today", Map.of("date", today, "presentEmployeeIds", todayPresent));

            jsonResponse(ex, 200, out);
        }
    }

    static class StaticHandler implements HttpHandler {
        @Override public void handle(HttpExchange ex) throws IOException {
            if ("OPTIONS".equalsIgnoreCase(ex.getRequestMethod())) { optionsCORS(ex); return; }

            String path = ex.getRequestURI().getPath();
            if ("/".equals(path)) path = "/index.html";
            Path file = Path.of("." + path).normalize();
            String mime = switch (file.getFileName().toString()) {
                case "index.html" -> "text/html";
                case "script.js"  -> "application/javascript";
                case "style.css"  -> "text/css";
                default -> "text/plain";
            };
            if (Files.exists(file) && Files.isRegularFile(file)) {
                byte[] bytes = Files.readAllBytes(file);
                Headers h = ex.getResponseHeaders();
                h.set("Content-Type", mime + "; charset=utf-8");
                h.set("Access-Control-Allow-Origin", "*");
                h.set("Access-Control-Allow-Headers", "Content-Type");
                h.set("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
                ex.sendResponseHeaders(200, bytes.length);
                try (OutputStream os = ex.getResponseBody()) { os.write(bytes); }
            } else {
                textResponse(ex, 404, "Not found", "text/plain");
            }
        }
    }

    public static void main(String[] args) throws Exception {
        int defaultPort = 9090;
// change if you like
        int port = choosePort(defaultPort);

        HttpServer server;
        try {
            server = HttpServer.create(new InetSocketAddress("0.0.0.0", port), 0);
        } catch (java.net.BindException e) {
            System.err.println("Port " + port + " is in use. Try another port:");
            System.err.println("  set PORT=9090   (Windows cmd)");
            System.err.println("  or pass: -Dport=9090");
            throw e;
        }

        // Thread pool
        server.setExecutor(Executors.newFixedThreadPool(Math.max(4, Runtime.getRuntime().availableProcessors())));

        // Routes
        server.createContext("/api/employees", new EmployeesHandler());
        server.createContext("/api/attendance", new AttendanceHandler());
        server.createContext("/api/leaves", new LeavesHandler());
        server.createContext("/api/leaves/decision", new LeavesHandler());
        server.createContext("/api/report", new ReportHandler());

        // simple static (optional)
        server.createContext("/", new StaticHandler());

        // Graceful shutdown
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            try { server.stop(0); } catch (Exception ignored) {}
            System.out.println("Server stopped.");
        }));

        server.start();
        System.out.println("Server running on http://localhost:" + port);
    }
}
