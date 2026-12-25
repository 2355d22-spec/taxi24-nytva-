package ru.taxi247.nytva;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.graphics.Color;
import android.view.Gravity;
import android.view.View;
import android.widget.*;
import org.json.JSONArray;
import org.json.JSONObject;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

public class MainActivity extends Activity {
    private LinearLayout root, content, offersContainer;
    private final int ink = Color.rgb(25,35,50), accent = Color.rgb(225,72,35);
    private ApiClient api;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean polling = false, onLine = false, quiet = false;
    private TextView connection, status, offersView;
    private String activeOrderId = "";

    private TextView label(String value, int size) {
        TextView t=new TextView(this); t.setText(value); t.setTextSize(size); t.setTextColor(ink);
        t.setPadding(0,8,0,8); return t;
    }
    private EditText field(String hint) {
        EditText e=new EditText(this); e.setSingleLine(true); e.setHint(hint); e.setTextColor(ink); return e;
    }
    private Button button(String title) {
        Button b=new Button(this); b.setText(title); b.setTextColor(Color.WHITE);
        b.setBackgroundTintList(android.content.res.ColorStateList.valueOf(accent)); return b;
    }
    private void info(String title,String body) {
        new AlertDialog.Builder(this).setTitle(title).setMessage(body).setPositiveButton("Понятно",null).show();
    }
    private JSONObject json(Object... values) {
        JSONObject o=new JSONObject();
        try { for(int i=0;i<values.length;i+=2)o.put(String.valueOf(values[i]),values[i+1]); }
        catch(Exception ignored) {}
        return o;
    }
    @Override public void onCreate(Bundle state) {
        super.onCreate(state); api=new ApiClient(this);
        root=new LinearLayout(this); root.setOrientation(LinearLayout.VERTICAL); root.setPadding(20,18,20,24);
        root.setBackgroundColor(Color.rgb(246,248,251));
        ScrollView scroll=new ScrollView(this); scroll.addView(root); setContentView(scroll);
        TextView heading=label("ТАКСИ 24/7 Нытва",25); heading.setTypeface(null,1); heading.setGravity(Gravity.CENTER);
        heading.setTextColor(accent); root.addView(heading);
        Button settings=button("Настройки подключения к серверу");
        settings.setOnClickListener(v->settings()); root.addView(settings);
        connection=label("",13); root.addView(connection); updateConnection();
        root.addView(label(BuildConfig.APP_ROLE.equals("PASSENGER")?"Приложение пассажира":"Приложение водителя",14));
        if(api.token().isEmpty()) { authScreen(); return; }
        if(BuildConfig.APP_ROLE.equals("PASSENGER")) passenger(); else driver();
    }
    private void updateConnection() {
        boolean ready=!api.baseUrl().isEmpty()&&!api.token().isEmpty();
        connection.setText(ready?"Подключение настроено · токен сохранён":"Сервер или токен не настроен");
    }
    private void settings() {
        LinearLayout box=new LinearLayout(this); box.setPadding(8,0,8,0); box.setOrientation(LinearLayout.VERTICAL);
        EditText url=field("HTTPS-адрес сервера, например https://api.example.ru");
        url.setText(api.baseUrl()); EditText token=field("Токен доступа (Bearer)");
        token.setSingleLine(false); token.setMinLines(2); token.setText(api.token());
        box.addView(label("Адрес API",14)); box.addView(url); box.addView(label("Токен доступа",14)); box.addView(token);
        new AlertDialog.Builder(this).setTitle("Подключение")
            .setMessage("Токен вводится вручную для тестирования. Не публикуйте его и не встраивайте секреты в APK.")
            .setView(box).setNegativeButton("Отмена",null)
            .setPositiveButton("Сохранить",(d,w)->{api.save(url.getText().toString(),token.getText().toString());updateConnection();})
            .show();
    }
    private void authScreen() {
        root.addView(label("Вход по номеру телефона",21));
        root.addView(label("Укажите российский номер. Мы отправим одноразовый код по SMS.",14));
        EditText phone=field("+7 900 000-00-00"); root.addView(phone);
        EditText otp=field("Код из SMS"); otp.setInputType(2); otp.setVisibility(View.GONE); root.addView(otp);
        Button send=button("Получить код"); root.addView(send);
        Button verify=button("Подтвердить и войти"); verify.setVisibility(View.GONE); root.addView(verify);
        final String role=BuildConfig.APP_ROLE;
        send.setOnClickListener(v->{
            String number=phone.getText().toString().trim();
            if(number.isEmpty()){info("Номер телефона","Введите номер телефона.");return;}
            send.setEnabled(false);
            api.request("POST","/v1/auth/otp/request",json("phone",number,"role",role),(c,r,e)->{
                send.setEnabled(true);
                if(e!=null){info("Не удалось отправить SMS",explain(e));return;}
                otp.setVisibility(View.VISIBLE); verify.setVisibility(View.VISIBLE);
                send.setText("Отправить код повторно через 60 секунд");
                send.setEnabled(false);
                handler.postDelayed(()->{if(!isFinishing()) {send.setText("Получить код");send.setEnabled(true);}},60000);
                info("Код отправлен","Проверьте SMS на телефоне. Код действует 5 минут.");
            });
        });
        verify.setOnClickListener(v->{
            String number=phone.getText().toString().trim(), code=otp.getText().toString().trim();
            if(code.length()!=6){info("Код","Введите шестизначный код из SMS.");return;}
            verify.setEnabled(false);
            api.request("POST","/v1/auth/otp/verify",json("phone",number,"role",role,"code",code),(c,r,e)->{
                verify.setEnabled(true);
                if(e!=null){info("Вход не выполнен",explain(e));return;}
                String token=r.optString("token","");
                if(token.isEmpty()){info("Ошибка входа","Сервер не вернул токен доступа.");return;}
                api.save(api.baseUrl(),token);
                info("Вход выполнен","Номер телефона подтверждён.");
                recreate();
            });
        });
    }
    private void passenger() {
        root.addView(label("Заказать поездку",21));
        EditText pickup=field("Адрес подачи"), destination=field("Куда едем?");
        root.addView(pickup); root.addView(destination);
        Spinner payment=new Spinner(this);
        payment.setAdapter(new ArrayAdapter<>(this,android.R.layout.simple_spinner_dropdown_item,new String[]{"Наличными","Переводом через СБП"}));
        root.addView(label("Способ оплаты",16)); root.addView(payment);
        root.addView(label("Нытва — Сергино: 1 000 ₽. Предварительный заказ будет добавлен после реализации выбора даты и времени.",13));
        Button order=button("Отправить заказ на сервер"); root.addView(order);
        order.setOnClickListener(v->{
            String from=pickup.getText().toString().trim(), to=destination.getText().toString().trim();
            if(from.length()<3||to.length()<3){info("Заполните адреса","Укажите адрес подачи и пункт назначения.");return;}
            JSONObject body=json("pickupAddress",from,"destinationAddress",to,"timing","NOW",
                "paymentMethod",payment.getSelectedItemPosition()==0?"CASH":"SBP");
            order.setEnabled(false);
            api.request("POST","/v1/orders",body,(code,result,error)->{
                order.setEnabled(true);
                if(error!=null) info("Заказ не создан",explain(error));
                else {
                    String id=result.optString("id");
                    String price=result.isNull("priceRub")?"уточняется":result.optString("priceRub")+" ₽";
                    info("Заказ отправлен","Номер: "+id+"\nСтоимость: "+price+"\nЗаявка принята сервером.");
                }
            });
        });
        root.addView(label("История и чат по заказу доступны после назначения водителя. Для реального оформления требуется действующий токен пассажира.",13));
    }
    private void driver() {
        root.addView(label("Кабинет водителя",21));
        status=label("Статус: не на линии",17); root.addView(status);
        Switch line=new Switch(this); line.setText("На линии"); root.addView(line);
        Switch doNotDisturb=new Switch(this); doNotDisturb.setText("Не беспокоить"); doNotDisturb.setEnabled(false); root.addView(doNotDisturb);
        line.setOnCheckedChangeListener((b,checked)->{
            if(!checked){doNotDisturb.setChecked(false);doNotDisturb.setEnabled(false);}
            else doNotDisturb.setEnabled(true);
            sendDriverStatus(checked,checked&&doNotDisturb.isChecked(),line,doNotDisturb);
        });
        doNotDisturb.setOnCheckedChangeListener((b,checked)->sendDriverStatus(line.isChecked(),checked,line,doNotDisturb));
        offersView=label("Активных предложений пока нет.",14); root.addView(offersView);
        offersContainer=new LinearLayout(this); offersContainer.setOrientation(LinearLayout.VERTICAL); root.addView(offersContainer);
        Button refresh=button("Обновить предложения"); refresh.setOnClickListener(v->loadOffers()); root.addView(refresh);
        Button stats=button("Статистика за сегодня"); stats.setOnClickListener(v->loadStats()); root.addView(stats);
        Button chats=button("Чаты водителей"); chats.setOnClickListener(v->loadChats()); root.addView(chats);
    }
    private void sendDriverStatus(boolean line,boolean dnd,Switch lineSwitch,Switch dndSwitch) {
        if(!line&&dnd){dndSwitch.setChecked(false);return;}
        api.request("PUT","/v1/driver/status",json("isOnLine",line,"doNotDisturb",dnd),(c,r,e)->{
            if(e!=null){info("Статус не сохранён",explain(e));lineSwitch.setOnCheckedChangeListener(null);lineSwitch.setChecked(false);lineSwitch.setOnCheckedChangeListener((b,x)->{if(!x){dndSwitch.setChecked(false);dndSwitch.setEnabled(false);}else dndSwitch.setEnabled(true);sendDriverStatus(x,x&&dndSwitch.isChecked(),lineSwitch,dndSwitch);});}
            else {onLine=line;quiet=dnd;status.setText(line?(dnd?"На линии · Не беспокоить":"На линии"):"Не на линии");}
        });
    }
    private void loadOffers() {
        api.request("GET","/v1/driver/offers",null,(c,r,e)->{
            if(e!=null){offersView.setText("Не удалось получить предложения: "+explain(e));return;}
            JSONArray offers=r.optJSONArray("offers"); if(offers==null||offers.length()==0){offersView.setText("Активных предложений пока нет.");return;}
            StringBuilder text=new StringBuilder("Новые заказы:\n");
            for(int i=0;i<offers.length();i++){
                JSONObject item=offers.optJSONObject(i), order=item==null?null:item.optJSONObject("order");
                if(order==null)continue;
                String id=item.optString("id");
                text.append("\n").append(order.optString("pickupAddress")).append(" → ").append(order.optString("destinationAddress"))
                    .append("\nОплата: ").append(order.optString("paymentMethod")).append("\n");
                Button accept=button("Принять заказ");
                accept.setOnClickListener(v->api.request("POST","/v1/driver/offers/"+id+"/accept",json(),(statusCode,result,error)->{
                    if(error!=null)info("Заказ недоступен",explain(error));
                    else {activeOrderId=result.optString("id");info("Заказ принят","Заказ закреплён за вами.");loadOffers();}
                }));
                offersContainer.addView(accept);
            }
            offersView.setText(text.toString());
        });
    }
    private void loadStats() {
        String today=new SimpleDateFormat("yyyy-MM-dd",Locale.US).format(new Date());
        api.request("GET","/v1/driver/me/statistics?from="+today+"&to="+today,null,(c,r,e)->{
            if(e!=null)info("Статистика",explain(e));
            else info("Заработок сегодня","Поездок: "+r.optInt("completedRides")+"\nВсего: "+r.optInt("totalRub")+" ₽\nНаличные: "+r.optInt("cashRub")+" ₽\nСБП: "+r.optInt("sbpRub")+" ₽");
        });
    }
    private void loadChats() {
        api.request("GET","/v1/driver/chats",null,(c,r,e)->{
            if(e!=null){info("Чаты",explain(e));return;}
            JSONArray chats=r.optJSONArray("chats"); if(chats==null||chats.length()==0){info("Чаты","Чаты пока не созданы.");return;}
            String[] names=new String[chats.length()]; String[] ids=new String[chats.length()];
            for(int i=0;i<chats.length();i++){JSONObject chat=chats.optJSONObject(i);ids[i]=chat.optString("id");names[i]=chat.optString("roomType").equals("GENERAL")?"Общий чат водителей":("Личный чат: "+chat.optString("otherDriverName","водитель"));}
            new AlertDialog.Builder(this).setTitle("Выберите чат").setItems(names,(d,which)->openChat(ids[which],names[which])).show();
        });
    }
    private void openChat(String room,String title) {
        api.request("GET","/v1/driver/chats/"+room+"/messages",null,(c,r,e)->{
            if(e!=null){info(title,explain(e));return;}
            JSONArray a=r.optJSONArray("messages");StringBuilder s=new StringBuilder();
            if(a!=null)for(int i=0;i<a.length();i++){JSONObject m=a.optJSONObject(i);s.append(m.optString("senderName","Водитель")).append(": ").append(m.optString("body")).append("\n");}
            EditText message=field("Сообщение");
            LinearLayout box=new LinearLayout(this);box.setOrientation(LinearLayout.VERTICAL);box.addView(label(s.length()==0?"Сообщений пока нет":s.toString(),13));box.addView(message);
            new AlertDialog.Builder(this).setTitle(title).setView(box).setNegativeButton("Закрыть",null).setPositiveButton("Отправить",(d,w)->{
                String body=message.getText().toString().trim();if(body.isEmpty())return;
                api.request("POST","/v1/driver/chats/"+room+"/messages",json("body",body),(cc,rr,ee)->{if(ee!=null)info("Не отправлено",explain(ee));else info("Чат","Сообщение отправлено.");});
            }).show();
        });
    }
    private String explain(String error) {
        if("AUTH_REQUIRED".equals(error)||"INVALID_TOKEN".equals(error)||"ACCOUNT_NOT_FOUND".equals(error))return "Сессия завершена. Перезапустите приложение и войдите по SMS.";
        if("SMS_PROVIDER_NOT_CONFIGURED".equals(error))return "На сервере не задан ключ SMS.RU (SMS_RU_API_ID).";
        if("OTP_RESEND_TOO_SOON".equals(error))return "Повторно запросить код можно через 60 секунд.";
        if("OTP_HOURLY_LIMIT".equals(error))return "Для этого номера достигнут лимит: не более 5 SMS в час. Попробуйте позже.";
        if("OTP_INVALID".equals(error))return "Неверный код. Проверьте SMS и попробуйте ещё раз.";
        if("OTP_EXPIRED_OR_NOT_FOUND".equals(error))return "Код истёк. Запросите новый SMS-код.";
        if("DRIVER_NOT_REGISTERED".equals(error))return "Водительский аккаунт ещё не создан администратором.";
        if("SMS_DELIVERY_FAILED".equals(error)||"SMS_PROVIDER_UNAVAILABLE".equals(error))return "SMS-шлюз не принял сообщение. Проверьте настройки SMS.RU и баланс.";
        if("PASSENGER_ORDERING_RESTRICTED".equals(error))return "Оформление заказов временно ограничено.";
        return error;
    }
    @Override protected void onResume(){super.onResume();polling=true;poll.run();}
    @Override protected void onPause(){polling=false;handler.removeCallbacks(poll);super.onPause();}
    private final Runnable poll=new Runnable(){public void run(){if(!polling)return;if(BuildConfig.APP_ROLE.equals("DRIVER")&&onLine&&!quiet)loadOffers();handler.postDelayed(this,5000);}};
}
